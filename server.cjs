#!/usr/bin/env node
"use strict";

// ─────────────────────────────────────────────────────────────────────────────
// cardimg-whitening-triangle-viewer — Read-only whitening dot overlay viewer
//
// Shows real card images with orange dots positioned by region/posRatio
// and sized by sqrt(areaRatio) * DOT_K — same logic as curve viewer (port 3096)
// but overlaid on the actual card image instead of an abstract SVG outline.
//
// Two views:
//   1. Grid (default) — all annotated cards as thumbnails with dot overlays
//   2. Detail — full-size image with dots, spot list, navigation
//
// Read-only. No editing. Reads annotation data from whitening-spotter.
// ─────────────────────────────────────────────────────────────────────────────

const http = require("http");
const fs = require("fs");
const path = require("path");

// Centering computation — from cardimg-curve/lib/derive.js
// Self-contained math: splines, homography, perspective-corrected border measurement
const derive = require("/Users/axiemaid/.openclaw/cardimg-curve/lib/derive.js");

// Constant border ratios (measured across 18 c20 cards, stdev < 0.15%)
// Total border as % of card dimension. Used to convert offset % → pixel band width.
const BORDER_PCT_H = 10.81; // L+R border as % of card width
const BORDER_PCT_V = 8.50;  // T+B border as % of card height

const ROOT = __dirname;
const PORT = process.env.PORT ? parseInt(process.env.PORT) : 3061;

// Data sources (same as whitening-spotter)
const SPOTTER_DATA_DIR = path.join(
  process.env.HOME || "/Users/axiemaid",
  ".openclaw/cardimg-whitening-spotter/data"
);
const CHAIN_ANNOTATOR_DIR = path.join(
  process.env.HOME || "/Users/axiemaid",
  ".openclaw/cardimg-chain-annotator/data"
);
const SPOTTER_CACHE = path.join(
  process.env.HOME || "/Users/axiemaid",
  ".openclaw/cardimg-whitening-spotter/cache"
);
const CARDIMG_API = process.env.CARDIMG_API || "http://localhost:3014";

const SHARED_CACHES = [
  SPOTTER_CACHE,
  path.join(process.env.HOME || "", ".openclaw/cardimg-chain-annotator/cache"),
  path.join(process.env.HOME || "", ".openclaw/cardimg/images"),
  path.join(process.env.HOME || "", ".openclaw/cardimg-indexer-data/images"),
];

// Dot styling — exact same as curve viewer (port 3096)
const DOT_K = 800;
const DOT_MIN_R = 2;
const DOT_HIT_R = 12;
const DOT_COLOR = "#D85A30";

const EDGE_REGIONS = ["top", "right", "bottom", "left"];

// ── Helpers ──────────────────────────────────────────────────────────────────

function mime(p) {
  const e = path.extname(p).toLowerCase();
  const known = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".gif": "image/gif",
  };
  if (known[e]) return known[e];
  if (e === ".bin") {
    try {
      const fd = fs.openSync(p, "r");
      const buf = Buffer.alloc(3);
      fs.readSync(fd, buf, 0, 3, 0);
      fs.closeSync(fd);
      if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
      if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e) return "image/png";
      if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46) return "image/webp";
    } catch {}
  }
  return "application/octet-stream";
}

function findCachedImage(txid) {
  const exts = [".jpg", ".png", ".jpeg", ".webp", ".bin"];
  for (const dir of SHARED_CACHES) {
    for (const ext of exts) {
      const p = path.join(dir, txid + ext);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

async function fetchAndCacheImage(txid) {
  const cached = findCachedImage(txid);
  if (cached) return cached;
  const r = await fetch(`${CARDIMG_API}/tx/${txid}`);
  if (!r.ok) throw new Error(`cardimg API ${r.status} for ${txid}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const local = path.join(SPOTTER_CACHE, txid + ".jpg");
  fs.writeFileSync(local, buf);
  return local;
}

// ── Geometry computation (same logic as whitening-spotter) ────────────────────

const CORNER_RATIO = 0.049;

function intersect(l1, l2) {
  const det = l1[0] * l2[1] - l2[0] * l1[1];
  if (Math.abs(det) < 1e-10) return null;
  return [
    (l1[1] * l2[2] - l2[1] * l1[2]) / det,
    (l2[0] * l1[2] - l1[0] * l2[2]) / det,
  ];
}

function normVec(x, y) {
  const len = Math.hypot(x, y);
  if (len < 1e-10) return [0, 0];
  return [x / len, y / len];
}

function inwardNormal(edgeDir, cardCenter, pointOnEdge) {
  const perp1 = [-edgeDir[1], edgeDir[0]];
  const perp2 = [edgeDir[1], -edgeDir[0]];
  const toCenter = [cardCenter[0] - pointOnEdge[0], cardCenter[1] - pointOnEdge[1]];
  if (perp1[0] * toCenter[0] + perp1[1] * toCenter[1] > 0) return perp1;
  return perp2;
}

function computeGeometry(ann) {
  if (!ann || !ann.edges || !ann.edges.outer) return null;
  const outerLines = {};
  for (const e of EDGE_REGIONS) {
    const fl = ann.edges.outer[e] && ann.edges.outer[e].fitted_line;
    if (fl) outerLines[e] = fl;
  }

  const corners = {};
  if (outerLines.top && outerLines.left) corners.tl = intersect(outerLines.top, outerLines.left);
  if (outerLines.top && outerLines.right) corners.tr = intersect(outerLines.top, outerLines.right);
  if (outerLines.bottom && outerLines.right) corners.br = intersect(outerLines.bottom, outerLines.right);
  if (outerLines.bottom && outerLines.left) corners.bl = intersect(outerLines.bottom, outerLines.left);
  if (!corners.tl || !corners.tr || !corners.br || !corners.bl) return null;

  const [tl, tr, br, bl] = [corners.tl, corners.tr, corners.br, corners.bl];
  const cardWpx = (Math.hypot(tr[0]-tl[0], tr[1]-tl[1]) + Math.hypot(br[0]-bl[0], br[1]-bl[1])) / 2;
  const cardHpx = (Math.hypot(bl[0]-tl[0], bl[1]-tl[1]) + Math.hypot(br[0]-tr[0], br[1]-tr[1])) / 2;
  const r = CORNER_RATIO * cardWpx;
  const ccx = (tl[0]+tr[0]+br[0]+bl[0])/4;
  const ccy = (tl[1]+tr[1]+br[1]+bl[1])/4;
  const cardCenter = [ccx, ccy];

  const cornerConfig = {
    TL: { pt: tl, e1End: tr, e2End: bl },
    TR: { pt: tr, e1End: tl, e2End: br },
    BR: { pt: br, e1End: bl, e2End: tr },
    BL: { pt: bl, e1End: br, e2End: tl },
  };

  const cornerDefs = {};
  const tangentPts = {};

  for (const [name, cfg] of Object.entries(cornerConfig)) {
    const cp = cfg.pt;
    const e1Dir = normVec(cfg.e1End[0]-cp[0], cfg.e1End[1]-cp[1]);
    const e2Dir = normVec(cfg.e2End[0]-cp[0], cfg.e2End[1]-cp[1]);
    const n1 = inwardNormal(e1Dir, cardCenter, cp);
    const n2 = inwardNormal(e2Dir, cardCenter, cp);
    const p1 = [cp[0]+n1[0]*r, cp[1]+n1[1]*r];
    const p2 = [cp[0]+n2[0]*r, cp[1]+n2[1]*r];
    const det = e1Dir[0]*(-e2Dir[1]) - (-e2Dir[0])*e1Dir[1];
    if (Math.abs(det) < 1e-10) continue;
    const rx2 = p2[0]-p1[0], ry2 = p2[1]-p1[1];
    const tt = (rx2*(-e2Dir[1]) - (-e2Dir[0])*ry2) / det;
    const arcCenter = [p1[0]+tt*e1Dir[0], p1[1]+tt*e1Dir[1]];
    const t1 = [arcCenter[0]-n1[0]*r, arcCenter[1]-n1[1]*r];
    const t2 = [arcCenter[0]-n2[0]*r, arcCenter[1]-n2[1]*r];
    const a1 = Math.atan2(t1[1]-arcCenter[1], t1[0]-arcCenter[0]);
    const a2 = Math.atan2(t2[1]-arcCenter[1], t2[0]-arcCenter[0]);
    const cornerAngle = Math.atan2(cp[1]-arcCenter[1], cp[0]-arcCenter[0]);
    const spanCCW = ((a2-a1)+2*Math.PI) % (2*Math.PI);
    const cornerFromA1 = ((cornerAngle-a1)+2*Math.PI) % (2*Math.PI);
    const ccw = cornerFromA1 <= spanCCW;
    const span = ccw ? spanCCW : 2*Math.PI - spanCCW;
    cornerDefs[name] = { center: arcCenter, radius: r, startAngle: a1, endAngle: a2, ccw, length: r*span };
    tangentPts[name] = { e1: t1, e2: t2 };
  }

  const edgeDefs = {};
  if (tangentPts.TL && tangentPts.TR) {
    const s = tangentPts.TL.e1, e = tangentPts.TR.e1;
    edgeDefs.top = { start: s, end: e, length: Math.hypot(e[0]-s[0], e[1]-s[1]) };
  }
  if (tangentPts.TR && tangentPts.BR) {
    const s = tangentPts.TR.e2, e = tangentPts.BR.e2;
    edgeDefs.right = { start: s, end: e, length: Math.hypot(e[0]-s[0], e[1]-s[1]) };
  }
  if (tangentPts.BL && tangentPts.BR) {
    const s = tangentPts.BL.e1, e = tangentPts.BR.e1;
    edgeDefs.bottom = { start: s, end: e, length: Math.hypot(e[0]-s[0], e[1]-s[1]) };
  }
  if (tangentPts.TL && tangentPts.BL) {
    const s = tangentPts.TL.e2, e = tangentPts.BL.e2;
    edgeDefs.left = { start: s, end: e, length: Math.hypot(e[0]-s[0], e[1]-s[1]) };
  }

  let cardAreaPx = 0;
  const pts = [tl, tr, br, bl];
  for (let i = 0; i < 4; i++) {
    const j = (i+1) % 4;
    cardAreaPx += pts[i][0]*pts[j][1] - pts[j][0]*pts[i][1];
  }
  cardAreaPx = Math.abs(cardAreaPx) / 2;

  return { corners, cornerDefs, edgeDefs, cardWpx, cardHpx, cardAreaPx, cardCenter };
}

// ── Polygon centroid ─────────────────────────────────────────────────────
// Returns [cx, cy] = average of polygon vertices, or null if no polygon.
function polygonCentroid(poly) {
  if (!poly || poly.length < 1) return null;
  var sx = 0, sy = 0;
  for (var i = 0; i < poly.length; i++) { sx += poly[i][0]; sy += poly[i][1]; }
  return [sx / poly.length, sy / poly.length];
}

// ── Map region + posRatio to pixel coordinates on the actual image ───────────

function regionToPixel(region, posRatio, geom) {
  if (region === "top") {
    const def = geom.edgeDefs.top;
    if (!def) return null;
    return [def.start[0] + posRatio*(def.end[0]-def.start[0]), def.start[1] + posRatio*(def.end[1]-def.start[1])];
  }
  if (region === "right") {
    const def = geom.edgeDefs.right;
    if (!def) return null;
    return [def.start[0] + posRatio*(def.end[0]-def.start[0]), def.start[1] + posRatio*(def.end[1]-def.start[1])];
  }
  if (region === "bottom") {
    const def = geom.edgeDefs.bottom;
    if (!def) return null;
    return [def.start[0] + posRatio*(def.end[0]-def.start[0]), def.start[1] + posRatio*(def.end[1]-def.start[1])];
  }
  if (region === "left") {
    const def = geom.edgeDefs.left;
    if (!def) return null;
    return [def.start[0] + posRatio*(def.end[0]-def.start[0]), def.start[1] + posRatio*(def.end[1]-def.start[1])];
  }
  // Corners
  const def = geom.cornerDefs[region];
  if (!def) return null;
  const span = def.ccw
    ? (((def.endAngle - def.startAngle) + 2*Math.PI) % (2*Math.PI))
    : (((def.startAngle - def.endAngle) + 2*Math.PI) % (2*Math.PI));
  let d;
  if (def.ccw) {
    d = posRatio * span;
    const angle = def.startAngle + d;
    return [def.center[0] + def.radius*Math.cos(angle), def.center[1] + def.radius*Math.sin(angle)];
  } else {
    d = posRatio * span;
    const angle = def.startAngle - d;
    return [def.center[0] + def.radius*Math.cos(angle), def.center[1] + def.radius*Math.sin(angle)];
  }
}

// ── Data loading ─────────────────────────────────────────────────────────────

function loadAllAnnotations() {
  if (!fs.existsSync(SPOTTER_DATA_DIR)) return [];
  return fs.readdirSync(SPOTTER_DATA_DIR)
    .filter(f => f.endsWith(".json"))
    .map(f => {
      try {
        return JSON.parse(fs.readFileSync(path.join(SPOTTER_DATA_DIR, f), "utf8"));
      } catch { return null; }
    })
    .filter(Boolean);
}

function loadAnnotation(txid) {
  const fp = path.join(SPOTTER_DATA_DIR, txid + ".json");
  if (!fs.existsSync(fp)) return null;
  return JSON.parse(fs.readFileSync(fp, "utf8"));
}

function loadEdgeAnnotation(txid) {
  const fp = path.join(CHAIN_ANNOTATOR_DIR, txid + ".json");
  if (!fs.existsSync(fp)) return null;
  try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch { return null; }
}

function getGeometry(txid) {
  const ann = loadEdgeAnnotation(txid);
  if (!ann) return null;
  return computeGeometry(ann);
}

// ── Centering: perspective-corrected border ratios ──────────────────────────
// Uses the same pipeline as cardimg-curve: splines → homography → border measurement
// Returns { offset_x, offset_y, left, right, top, bottom } or null
// Only meaningful for front cards (backs have no inner border)
function computeCenteringData(txid) {
  const ann = loadEdgeAnnotation(txid);
  if (!ann || !ann.edges || !ann.edges.inner) return null;
  if (ann.side && ann.side !== "front") return null;
  try {
    const centering = derive.computeCentering(ann);
    if (!centering) return null;
    return {
      offset_x: Math.round((centering.left - 50) * 100) / 100,
      offset_y: Math.round((centering.top - 50) * 100) / 100,
      left: centering.left,
      right: centering.right,
      top: centering.top,
      bottom: centering.bottom,
    };
  } catch (e) {
    return null;
  }
}

// Extract edge annotation points for client-side rendering.
// Returns { outer: {top:[[x,y],...], right:..., ...}, inner: {...} } or null
function extractEdgePoints(txid) {
  const ann = loadEdgeAnnotation(txid);
  if (!ann || !ann.edges) return null;
  const result = {};
  for (const layer of ["outer", "inner"]) {
    if (!ann.edges[layer]) continue;
    const layerData = {};
    for (const edge of ["top", "right", "bottom", "left"]) {
      const e = ann.edges[layer][edge];
      if (!e) continue;
      const entry = {};
      if (e.points) entry.points = e.points;
      if (e.fitted_line) entry.fitted_line = e.fitted_line;
      if (Object.keys(entry).length > 0) layerData[edge] = entry;
    }
    if (Object.keys(layerData).length > 0) result[layer] = layerData;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function formatRatio(r) {
  if (r == null) return "—";
  if (r === 0) return "0";
  if (r < 0.0001) return r.toExponential(1);
  return (r * 100).toFixed(3) + "%";
}

function regionLabel(region) {
  const labels = {
    top: "top edge", right: "right edge", bottom: "bottom edge", left: "left edge",
    TL: "top-left corner", TR: "top-right corner", BR: "bottom-right corner", BL: "bottom-left corner",
  };
  return labels[region] || region;
}

// ── Build annotation list with geometry for API ─────────────────────────────

function buildAnnotationList() {
  const items = loadAllAnnotations();
  return items.map(item => {
    const geom = getGeometry(item.txid);
    // Compute dot pixel positions for client-side rendering
    const dots = [];
    if (geom && item.spots) {
      for (const spot of item.spots) {
        if (!spot.areaRatio || spot.areaRatio < 0.000001) continue;
        // Use polygon centroid when available, fall back to region+posRatio
        const pos = polygonCentroid(spot.polygon_px) || regionToPixel(spot.region, spot.posRatio, geom);
        if (!pos) continue;
        // Dot radius scaled to image space — same visual proportion as curve viewer.
        // Curve viewer: r = DOT_K * sqrt(areaRatio) on a 140px outline.
        // Image space: scale by cardWpx/OUTLINE_W so dots are proportionally identical.
        const OUTLINE_W = 140;
        const scale = geom.cardWpx / OUTLINE_W;
        const radius = Math.max(DOT_MIN_R * scale, DOT_K * Math.sqrt(spot.areaRatio) * scale);
        dots.push({
          x: pos[0],
          y: pos[1],
          r: radius,
          region: spot.region,
          posRatio: spot.posRatio,
          areaRatio: spot.areaRatio,
        });
      }
    }
    // Compute centering + corners for front cards with inner edges
    const centering = computeCenteringData(item.txid);
    const corners = geom ? geom.corners : null;
    const edgePoints = extractEdgePoints(item.txid);

    return {
      txid: item.txid,
      card_id: item.card_id,
      side: item.side,
      total_area_ratio: item.total_area_ratio || 0,
      whitening: item.whitening || null,
      spot_count: (item.spots || []).length,
      image_width_px: item.image_width_px,
      image_height_px: item.image_height_px,
      dots,
      centering,
      edge_points: edgePoints,
      geometry: geom ? {
        card_width_px: Math.round(geom.cardWpx),
        card_height_px: Math.round(geom.cardHpx),
        corners,
        corner_arcs: geom.cornerDefs,
        edge_tangents: geom.edgeDefs,
      } : null,
    };
  });
}

// ── HTTP Server ──────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;

  if (p === "/" || p === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(FRONTEND_HTML);
    return;
  }
  if (p === "/style.css") {
    res.writeHead(200, { "Content-Type": "text/css" });
    res.end(FRONTEND_CSS);
    return;
  }
  if (p === "/app.js") {
    res.writeHead(200, { "Content-Type": "application/javascript" });
    res.end(FRONTEND_JS);
    return;
  }

  // API: list all annotations with dot data
  if (p === "/api/annotations" && req.method === "GET") {
    try {
      const items = buildAnnotationList();
      json(res, 200, { items, count: items.length });
    } catch (e) {
      json(res, 500, { error: e.message });
    }
    return;
  }

  // API: single annotation detail
  if (p === "/api/annotation" && req.method === "GET") {
    const txid = url.searchParams.get("txid");
    if (!txid) { json(res, 400, { error: "no txid" }); return; }
    const item = loadAnnotation(txid);
    if (!item) { json(res, 404, { error: "not found" }); return; }
    const geom = getGeometry(txid);
    const dots = [];
    if (geom && item.spots) {
      for (const spot of item.spots) {
        if (!spot.areaRatio || spot.areaRatio < 0.000001) continue;
        const pos = polygonCentroid(spot.polygon_px) || regionToPixel(spot.region, spot.posRatio, geom);
        if (!pos) continue;
        const OUTLINE_W = 140;
        const scale = geom.cardWpx / OUTLINE_W;
        const radius = Math.max(DOT_MIN_R * scale, DOT_K * Math.sqrt(spot.areaRatio) * scale);
        dots.push({
          x: pos[0], y: pos[1], r: radius,
          region: spot.region, posRatio: spot.posRatio, areaRatio: spot.areaRatio,
          area_px: spot.area_px,
        });
      }
    }
    const centering = computeCenteringData(txid);
    const edgePoints = extractEdgePoints(txid);
    json(res, 200, {
      ...item,
      dots,
      centering,
      edge_points: edgePoints,
      geometry: geom ? {
        card_width_px: Math.round(geom.cardWpx),
        card_height_px: Math.round(geom.cardHpx),
        card_area_px: Math.round(geom.cardAreaPx),
        corners: geom.corners,
        corner_arcs: geom.cornerDefs,
        edge_tangents: geom.edgeDefs,
      } : null,
    });
    return;
  }

  // API: serve card image
  if (p.startsWith("/api/image/") && req.method === "GET") {
    const txid = decodeURIComponent(p.slice("/api/image/".length));
    try {
      const fp = await fetchAndCacheImage(txid);
      res.writeHead(200, { "Content-Type": mime(fp) });
      fs.createReadStream(fp).pipe(res);
    } catch (e) { json(res, 500, { error: e.message }); }
    return;
  }

  json(res, 404, { error: "not found" });
});

server.listen(PORT, () => {
  console.log(`Whitening Triangle Viewer → http://localhost:${PORT}`);
  console.log(`Data: ${SPOTTER_DATA_DIR}`);
  console.log(`Chain annotator: ${CHAIN_ANNOTATOR_DIR}`);
});

function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(b) });
  res.end(b);
}

// ════════════════════════════════════════════════════════
// FRONTEND HTML
// ════════════════════════════════════════════════════════
const FRONTEND_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Whitening Viewer</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<div id="app">
  <header>
    <h1>Whitening Viewer</h1>
    <span class="subtitle">Dot overlay on card images</span>
    <nav id="view-nav">
      <button id="nav-grid" class="active" onclick="showGrid()">Grid</button>
      <button id="nav-detail" onclick="showDetailFromHash()">Detail</button>
    </nav>
    <div class="header-controls">
      <select id="sort-select" onchange="renderGrid()">
        <option value="card">By card</option>
        <option value="cleanest" selected>Cleanest first</option>
        <option value="worst">Worst first</option>
      </select>
      <select id="side-filter" onchange="renderGrid()">
        <option value="both">All sides</option>
        <option value="front">Front only</option>
        <option value="back">Back only</option>
      </select>
      <span class="count" id="count"></span>
      <button id="centering-toggle" class="toggle-btn active red-toggle" onclick="toggleCentering()">Centering</button>
      <button id="ideal-border-toggle" class="toggle-btn active cyan-toggle" onclick="toggleIdealBorder()">Ideal Border</button>
      <button id="card-image-toggle" class="toggle-btn active gray-toggle" onclick="toggleCardImage()">Card Image</button>
      <button id="edges-toggle" class="toggle-btn active green-toggle" onclick="toggleEdges()">Edges</button>
      <button id="whitening-toggle" class="toggle-btn active orange-toggle" onclick="toggleWhitening()">Whitening</button>
      <label class="cluster-control">Merge: <input type="range" id="cluster-slider" min="0" max="10" value="3" step="1" onchange="onClusterChange()"><span id="cluster-val">3%</span></label>
    </div>
  </header>

  <main id="main">
    <div id="grid-view" class="view active"></div>
    <div id="detail-view" class="view"></div>
  </main>
</div>
<script src="app.js"></script>
</body>
</html>`;

// ════════════════════════════════════════════════════════
// FRONTEND CSS
// ════════════════════════════════════════════════════════
const FRONTEND_CSS = `* { margin: 0; padding: 0; box-sizing: border-box; }
body { background: #0d1117; color: #c9d1d9; font: 14px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; min-height: 100vh; }

header { background: #161b22; border-bottom: 1px solid #30363d; padding: 16px 24px; display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
header h1 { font-size: 18px; color: #e94560; }
header .subtitle { color: #6e7681; font-size: 13px; }
#view-nav { display: flex; gap: 4px; margin-left: 12px; }
#view-nav button { background: #21262d; color: #8b949e; border: 1px solid #30363d; border-radius: 4px; padding: 4px 12px; cursor: pointer; font-size: 13px; }
#view-nav button.active { background: #1f6feb; color: #fff; border-color: #1f6feb; }
.header-controls { margin-left: auto; display: flex; gap: 8px; align-items: center; }
.header-controls select { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; border-radius: 4px; padding: 4px 8px; font-size: 13px; }
.header-controls .count { color: #8b949e; font-size: 13px; min-width: 60px; }

main { padding: 24px; }
.view { display: none; }
.view.active { display: block; }

/* Grid view */
.grid { display: flex; flex-wrap: wrap; gap: 24px; justify-content: flex-start; }
.grid-card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; overflow: hidden; cursor: pointer; transition: border-color 0.15s; width: 220px; }
.grid-card:hover { border-color: #1f6feb; }
.grid-card-thumb { position: relative; width: 220px; height: 280px; overflow: hidden; background: #0d1117; }
.grid-card-thumb img { width: 100%; height: 100%; object-fit: contain; }
.grid-card-thumb canvas { position: absolute; top: 0; left: 0; width: 100%; height: 100%; pointer-events: none; }
.grid-card-info { padding: 10px 14px; }
.grid-card-info .card-id { font-size: 14px; font-weight: 600; color: #c9d1d9; }
.grid-card-info .side { font-size: 11px; color: #6e7681; text-transform: uppercase; letter-spacing: 0.5px; }
.grid-card-info .total { font-size: 13px; color: #e94560; font-weight: 500; margin-top: 4px; font-variant-numeric: tabular-nums; }
.grid-card-info .spots { font-size: 11px; color: #8b949e; }
.grid-card.none .grid-card-info .total { color: #6e7681; }
.grid-card-info .rank { font-size: 11px; color: #8b949e; font-variant-numeric: tabular-nums; }

/* Detail view */
.detail-header { display: flex; align-items: center; gap: 16px; margin-bottom: 16px; }
.detail-header h2 { font-size: 20px; color: #c9d1d9; }
.detail-header .meta { color: #6e7681; font-size: 13px; }
.detail-header .back-btn { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; border-radius: 4px; padding: 6px 14px; cursor: pointer; font-size: 13px; }
.detail-header .back-btn:hover { background: #30363d; }

.detail-body { display: flex; gap: 24px; align-items: stretch; height: calc(100vh - 200px); }
.detail-canvas-area { flex: 1; overflow: hidden; background: #0d1117; border: 1px solid #30363d; border-radius: 8px; position: relative; cursor: grab; }
.detail-canvas-area:active { cursor: grabbing; }
.detail-canvas-wrap { position: absolute; transform-origin: 0 0; will-change: transform; }
.detail-canvas-wrap canvas { display: block; }
.detail-canvas-wrap .overlay-canvas { position: absolute; top: 0; left: 0; pointer-events: none; }
.detail-toolbar { display: flex; gap: 4px; align-items: center; margin-bottom: 12px; }
.detail-toolbar button { background: #21262d; color: #c9d1d9; border: 1px solid #30363d; border-radius: 4px; padding: 4px 10px; cursor: pointer; font-size: 13px; }
.detail-toolbar button:hover { background: #30363d; }
.detail-toolbar .zoom-val { color: #8b949e; font-size: 13px; min-width: 50px; text-align: center; }

.detail-sidebar { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 16px; min-width: 260px; max-width: 320px; }
.detail-sidebar h3 { font-size: 13px; color: #8b949e; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px; }
.detail-sidebar .stat { display: flex; justify-content: space-between; padding: 4px 0; font-size: 13px; }
.detail-sidebar .stat .label { color: #6e7681; }
.detail-sidebar .stat .val { color: #c9d1d9; font-variant-numeric: tabular-nums; }
.detail-sidebar .spot-list { margin-top: 12px; }
.detail-sidebar .spot-item { display: flex; align-items: center; gap: 8px; padding: 6px 0; font-size: 12px; font-family: monospace; color: #8b949e; border-bottom: 1px solid #21262d; }
.detail-sidebar .spot-item .region { color: #fbb13c; min-width: 50px; }
.detail-sidebar .spot-item .ratio { color: #4ecca3; }
.detail-sidebar .spot-dot { width: 8px; height: 8px; border-radius: 50%; background: #D85A30; flex-shrink: 0; }

.empty { text-align: center; padding: 80px 20px; color: #6e7681; font-size: 15px; }

/* Tooltip */
.tooltip { position: fixed; background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 6px 10px; font-size: 12px; color: #c9d1d9; pointer-events: none; z-index: 1000; display: none; font-variant-numeric: tabular-nums; box-shadow: 0 4px 12px rgba(0,0,0,0.4); }

.scale-note { text-align: center; color: #6e7681; font-size: 11px; margin-top: 20px; padding-top: 12px; border-top: 1px solid #21262d; }
.tri-legend { display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 8px; font-size: 11px; color: #8b949e; }
.tri-legend .gradient { width: 120px; height: 10px; background: linear-gradient(to right, rgb(255,210,40), rgb(248,81,73)); border-radius: 3px; border: 1px solid #30363d; }
.cluster-control { display: flex; align-items: center; gap: 4px; font-size: 12px; color: #8b949e; }
.cluster-control input[type=range] { width: 80px; }
.cluster-control span { min-width: 28px; text-align: right; }

.toggle-btn { background: #21262d; color: #8b949e; border: 1px solid #30363d; border-radius: 4px; padding: 4px 12px; cursor: pointer; font-size: 13px; }
.toggle-btn:hover { border-color: #484f58; }
.toggle-btn.red-toggle.active { background: #da3633; color: #fff; border-color: #da3633; }
.toggle-btn.red-toggle:hover { border-color: #f85149; }
.toggle-btn.cyan-toggle.active { background: #1f6feb; color: #fff; border-color: #1f6feb; }
.toggle-btn.cyan-toggle:hover { border-color: #388bfd; }
.toggle-btn.gray-toggle.active { background: #30363d; color: #c9d1d9; border-color: #484f58; }
.toggle-btn.gray-toggle:hover { border-color: #58a6ff; }
.toggle-btn.green-toggle.active { background: #238636; color: #fff; border-color: #238636; }
.toggle-btn.green-toggle:hover { border-color: #2ea043; }
.toggle-btn.orange-toggle.active { background: #d85a30; color: #fff; border-color: #d85a30; }
.toggle-btn.orange-toggle:hover { border-color: #e8855a; }

.centering-info { margin-top: 12px; padding-top: 12px; border-top: 1px solid #21262d; }
.centering-info .stat { display: flex; justify-content: space-between; padding: 4px 0; font-size: 13px; }
.centering-info .stat .label { color: #6e7681; }
.centering-info .stat .val { color: #c9d1d9; font-variant-numeric: tabular-nums; }
.centering-info .offset-bar { display: flex; align-items: center; gap: 8px; margin: 4px 0; font-size: 12px; }
.centering-info .offset-bar .label { color: #6e7681; min-width: 60px; }
.centering-info .offset-bar .bar-container { flex: 1; height: 8px; background: #21262d; border-radius: 4px; position: relative; }
.centering-info .offset-bar .bar-center { position: absolute; left: 50%; top: -2px; bottom: -2px; width: 1px; background: #484f58; }
.centering-info .offset-bar .bar-fill { position: absolute; top: 0; bottom: 0; border-radius: 2px; }`;

// ════════════════════════════════════════════════════════
// FRONTEND JS
// ════════════════════════════════════════════════════════
const FRONTEND_JS = `'use strict';

let allData = [];
let currentTxid = null;
let showCentering = true;
let showIdealBorder = true;
let showCardImage = true;
let showEdges = true;
let showWhitening = true;
let globalArMax = 0.0002;
let clusterThreshold = 0.03; // fraction of card width for merging nearby spots
let rankList = []; // sorted total_area_ratio values for percentile lookup

// ── Data loading ──
async function loadData() {
  try {
    const res = await fetch('/api/annotations');
    const data = await res.json();
    allData = data.items || [];
    // Compute global max areaRatio for relative color scale
    globalArMax = 0;
    for (var i = 0; i < allData.length; i++) {
      var dots = allData[i].dots || [];
      for (var j = 0; j < dots.length; j++) {
        if (dots[j].areaRatio > globalArMax) globalArMax = dots[j].areaRatio;
      }
    }
    if (globalArMax <= 0) globalArMax = 0.0002;
    // Build sorted rank list for percentile lookup
    rankList = allData.filter(function(d) { return d.side === "front"; }).map(function(d) { return d.total_area_ratio || 0; }).sort(function(a,b) { return a - b; });
    if (location.hash) {
      const txid = location.hash.slice(1);
      if (allData.find(i => i.txid === txid)) {
        showDetail(txid);
        return;
      }
    }
    renderGrid();
  } catch (e) {
    document.getElementById('grid-view').innerHTML = '<div class="empty">Failed to load: ' + e.message + '</div>';
  }
}

// ── Format helpers ──
function formatRatio(r) {
  if (r == null) return '—';
  if (r === 0) return '0';
  if (r < 0.0001) return r.toExponential(1);
  return (r * 100).toFixed(3) + '%';
}

// Percentile rank: what % of items have <= total whitening than this one
function percentileRank(total) {
  if (!rankList || rankList.length === 0) return null;
  if (total <= 0) return 0;
  var n = rankList.length;
  // Count items with strictly lower total
  var below = 0;
  for (var i = 0; i < n; i++) {
    if (rankList[i] < total) below++;
  }
  return Math.round((below / n) * 100);
}

// Rank as fraction: 1/n (best) to n/n (worst)
function rankFraction(total) {
  if (!rankList || rankList.length === 0) return null;
  if (total <= 0) return null;
  var n = rankList.length;
  // Count items with strictly greater total (rank 1 = most whitening)
  var above = 0;
  for (var i = 0; i < n; i++) {
    if (rankList[i] > total) above++;
  }
  return (above + 1) + '/' + n;
}

function regionLabel(region) {
  const labels = {
    top: 'top edge', right: 'right edge', bottom: 'bottom edge', left: 'left edge',
    TL: 'top-left corner', TR: 'top-right corner', BR: 'bottom-right corner', BL: 'bottom-left corner',
  };
  return labels[region] || region;
}

// ── Centering overlay helpers ──────────────────────────────────────────────
function normVec(x, y) {
  const len = Math.hypot(x, y);
  if (len < 1e-10) return [0, 0];
  return [x / len, y / len];
}

// Draw red semi-transparent bands on card edges where artwork is offset.
// Band width = |offset| / 100 * (borderPct / 100) * cardDimension
// Bands are clipped to the card polygon (corners from edge annotation).
// Works in any coordinate space: pass scale + offX/offY for display-space rendering,
// or scale=1, offX=0, offY=0 for image-space rendering.
function drawCenteringBands(ctx, item, scale, offX, offY) {
  if (!showCentering) return;
  if (!item.centering || !item.geometry || !item.geometry.corners) return;
  var c = item.centering;
  var corners = item.geometry.corners;
  var tl = corners.tl, tr = corners.tr, br = corners.br, bl = corners.bl;
  if (!tl || !tr || !br || !bl) return;

  var cardW = item.geometry.card_width_px;
  var cardH = item.geometry.card_height_px;
  var halfBH = 10.81 / 2 / 100;
  var halfBV = 8.50 / 2 / 100;
  var insetL = halfBH * cardW;
  var insetR = halfBH * cardW;
  var insetT = halfBV * cardH;
  var insetB = halfBV * cardH;

  // Edge vectors and unit vectors (same as drawIdealBorder)
  var topDx = tr[0]-tl[0], topDy = tr[1]-tl[1];
  var leftDx = bl[0]-tl[0], leftDy = bl[1]-tl[1];
  var rightDx = br[0]-tr[0], rightDy = br[1]-tr[1];
  var botDx = br[0]-bl[0], botDy = br[1]-bl[1];
  var topLen = Math.hypot(topDx, topDy);
  var leftLen = Math.hypot(leftDx, leftDy);
  var rightLen = Math.hypot(rightDx, rightDy);
  var botLen = Math.hypot(botDx, botDy);
  if (topLen < 1 || leftLen < 1) return;
  var utx = topDx/topLen, uty = topDy/topLen;
  var ulx = leftDx/leftLen, uly = leftDy/leftLen;
  var urx = rightDx/rightLen, ury = rightDy/rightLen;
  var ubx = botDx/botLen,  uby = botDy/botLen;

  // Ideal inner border corners
  var idealTL = [tl[0] + utx*insetL + ulx*insetT, tl[1] + uty*insetL + uly*insetT];
  var idealTR = [tr[0] - utx*insetR + urx*insetT, tr[1] - uty*insetR + ury*insetT];
  var idealBR = [br[0] - ubx*insetR - urx*insetB, br[1] - uby*insetR - ury*insetB];
  var idealBL = [bl[0] + ubx*insetL - ulx*insetB, bl[1] + uby*insetL - uly*insetB];

  // Actual inner border corners (from fitted line intersections)
  var ep = item.edge_points;
  var actualTL = null, actualTR = null, actualBR = null, actualBL = null;
  if (ep && ep.inner) {
    function lineIntersect(l1, l2) {
      var det = l1[0]*l2[1] - l1[1]*l2[0];
      if (Math.abs(det) < 1e-10) return null;
      return [(l1[1]*l2[2] - l2[1]*l1[2]) / det, (l2[0]*l1[2] - l1[0]*l2[2]) / det];
    }
    var fl = {};
    for (var en in ep.inner) {
      if (ep.inner[en].fitted_line) fl[en] = ep.inner[en].fitted_line;
    }
    if (fl.top && fl.left) actualTL = lineIntersect(fl.top, fl.left);
    if (fl.top && fl.right) actualTR = lineIntersect(fl.top, fl.right);
    if (fl.bottom && fl.right) actualBR = lineIntersect(fl.bottom, fl.right);
    if (fl.bottom && fl.left) actualBL = lineIntersect(fl.bottom, fl.left);
  }

  // If no actual inner corners, fall back to outer-edge bands
  if (!actualTL || !actualTR || !actualBR || !actualBL) {
    drawCenteringBandsLegacy(ctx, item, scale, offX, offY, c, corners, cardW, cardH);
    return;
  }

  ctx.save();
  ctx.fillStyle = 'rgba(255, 30, 30, 0.35)';

  // For each edge, fill on the side where border is too thick
  // (area that isn't artwork but should be).
  // offset_x < 0 → left-heavy → artwork shifted left → extra border on RIGHT → fill right
  // offset_x > 0 → right-heavy → artwork shifted right → extra border on LEFT → fill left
  // offset_y < 0 → top-heavy → artwork shifted up → extra border on BOTTOM → fill bottom
  // offset_y > 0 → bottom-heavy → artwork shifted down → extra border on TOP → fill top

  // Bottom: artwork up → actual bottom inner is higher than ideal → fill between them
  if (c.offset_y < 0 && actualBL && actualBR) {
    fillQuad(ctx, actualBL, actualBR, idealBL, idealBR, scale, offX, offY);
  }
  // Top: artwork down → actual top inner is lower than ideal → fill between them
  if (c.offset_y > 0 && actualTL && actualTR) {
    fillQuad(ctx, idealTL, idealTR, actualTL, actualTR, scale, offX, offY);
  }
  // Right: artwork left → actual right inner is left of ideal → fill between them
  if (c.offset_x < 0 && actualTR && actualBR) {
    fillQuad(ctx, actualTR, actualBR, idealTR, idealBR, scale, offX, offY);
  }
  // Left: artwork right → actual left inner is right of ideal → fill between them
  if (c.offset_x > 0 && actualTL && actualBL) {
    fillQuad(ctx, idealTL, idealBL, actualTL, actualBL, scale, offX, offY);
  }

  ctx.restore();
}

// Fill a quad between two line segments (a1→a2 and b1→b2)
function fillQuad(ctx, a1, a2, b1, b2, scale, offX, offY) {
  ctx.beginPath();
  ctx.moveTo(offX + a1[0]*scale, offY + a1[1]*scale);
  ctx.lineTo(offX + a2[0]*scale, offY + a2[1]*scale);
  ctx.lineTo(offX + b2[0]*scale, offY + b2[1]*scale);
  ctx.lineTo(offX + b1[0]*scale, offY + b1[1]*scale);
  ctx.closePath();
  ctx.fill();
}

// Legacy: draw bands on outer card edge (fallback when no inner fitted lines)
function drawCenteringBandsLegacy(ctx, item, scale, offX, offY, c, corners, cardW, cardH) {
  var tl = corners.tl, tr = corners.tr, br = corners.br, bl = corners.bl;
  var center = [(tl[0]+tr[0]+br[0]+bl[0])/4, (tl[1]+tr[1]+br[1]+bl[1])/4];
  var BORDER_H = 10.81, BORDER_V = 8.50;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(offX + tl[0]*scale, offY + tl[1]*scale);
  ctx.lineTo(offX + tr[0]*scale, offY + tr[1]*scale);
  ctx.lineTo(offX + br[0]*scale, offY + br[1]*scale);
  ctx.lineTo(offX + bl[0]*scale, offY + bl[1]*scale);
  ctx.closePath();
  ctx.clip();
  ctx.fillStyle = 'rgba(255, 30, 30, 0.35)';
  function drawBand(edgeStart, edgeEnd, bandPx) {
    if (bandPx <= 0.5) return;
    var eDir = normVec(edgeEnd[0]-edgeStart[0], edgeEnd[1]-edgeStart[1]);
    var inX = -eDir[1], inY = eDir[0];
    if (inX*(center[0]-edgeStart[0]) + inY*(center[1]-edgeStart[1]) < 0) { inX = -inX; inY = -inY; }
    var p1x = offX + edgeStart[0]*scale, p1y = offY + edgeStart[1]*scale;
    var p2x = offX + edgeEnd[0]*scale,   p2y = offY + edgeEnd[1]*scale;
    var p3x = offX + (edgeEnd[0]+inX*bandPx)*scale,   p3y = offY + (edgeEnd[1]+inY*bandPx)*scale;
    var p4x = offX + (edgeStart[0]+inX*bandPx)*scale, p4y = offY + (edgeStart[1]+inY*bandPx)*scale;
    ctx.beginPath(); ctx.moveTo(p1x, p1y); ctx.lineTo(p2x, p2y); ctx.lineTo(p3x, p3y); ctx.lineTo(p4x, p4y); ctx.closePath(); ctx.fill();
  }
  if (c.offset_x < 0) drawBand(tl, bl, Math.abs(c.offset_x)/100*(BORDER_H/100)*cardW);
  if (c.offset_x > 0) drawBand(tr, br, Math.abs(c.offset_x)/100*(BORDER_H/100)*cardW);
  if (c.offset_y < 0) drawBand(tl, tr, Math.abs(c.offset_y)/100*(BORDER_V/100)*cardH);
  if (c.offset_y > 0) drawBand(bl, br, Math.abs(c.offset_y)/100*(BORDER_V/100)*cardH);
  ctx.restore();
}

// Draw the ideal 50/50 border outline — where the artwork border would sit
// if the card were perfectly centered. Uses the constant border ratios
// (BORDER_PCT_H=10.81%, BORDER_PCT_V=8.50%) split evenly per side.
// Drawn as a thin cyan dashed rectangle, clipped to the card polygon.
function drawIdealBorder(ctx, item, scale, offX, offY) {
  if (!showIdealBorder) return;
  if (!item.geometry || !item.geometry.corners) return;
  var corners = item.geometry.corners;
  var tl = corners.tl, tr = corners.tr, br = corners.br, bl = corners.bl;
  if (!tl || !tr || !br || !bl) return;

  var cardW = item.geometry.card_width_px;
  var cardH = item.geometry.card_height_px;
  var halfBH = 10.81 / 2 / 100; // 5.405% per side
  var halfBV = 8.50 / 2 / 100;  // 4.25% per side
  var insetL = halfBH * cardW;
  var insetR = halfBH * cardW;
  var insetT = halfBV * cardH;
  var insetB = halfBV * cardH;

  // Edge vectors and unit vectors
  var topDx = tr[0]-tl[0], topDy = tr[1]-tl[1];
  var leftDx = bl[0]-tl[0], leftDy = bl[1]-tl[1];
  var rightDx = br[0]-tr[0], rightDy = br[1]-tr[1];
  var botDx = br[0]-bl[0], botDy = br[1]-bl[1];

  var topLen = Math.hypot(topDx, topDy);
  var leftLen = Math.hypot(leftDx, leftDy);
  var rightLen = Math.hypot(rightDx, rightDy);
  var botLen = Math.hypot(botDx, botDy);
  if (topLen < 1 || leftLen < 1) return;

  var utx = topDx/topLen, uty = topDy/topLen;
  var ulx = leftDx/leftLen, uly = leftDy/leftLen;
  var urx = rightDx/rightLen, ury = rightDy/rightLen;
  var ubx = botDx/botLen,  uby = botDy/botLen;

  // Ideal corners: outer corner + inset along both adjacent edge directions
  var idealTL = [tl[0] + utx*insetL + ulx*insetT, tl[1] + uty*insetL + uly*insetT];
  var idealTR = [tr[0] - utx*insetR + urx*insetT, tr[1] - uty*insetR + ury*insetT];
  var idealBR = [br[0] - ubx*insetR - urx*insetB, br[1] - uby*insetR - ury*insetB];
  var idealBL = [bl[0] + ubx*insetL - ulx*insetB, bl[1] + uby*insetL - uly*insetB];

  ctx.save();
  ctx.strokeStyle = '#58a6ff';
  ctx.lineWidth = Math.max(1, 2 * scale);
  ctx.setLineDash([8 * scale, 4 * scale]);

  ctx.beginPath();
  ctx.moveTo(offX + idealTL[0]*scale, offY + idealTL[1]*scale);
  ctx.lineTo(offX + idealTR[0]*scale, offY + idealTR[1]*scale);
  ctx.lineTo(offX + idealBR[0]*scale, offY + idealBR[1]*scale);
  ctx.lineTo(offX + idealBL[0]*scale, offY + idealBL[1]*scale);
  ctx.closePath();
  ctx.stroke();

  ctx.restore();
}

// Draw continuous border outlines for outer and inner edges.
// Outer: edge tangent points → corner arcs → next edge → ... → closed path
// Inner: annotation polylines connected corner to corner (no arcs)
function drawEdgeAnnotations(ctx, item, scale, offX, offY) {
  if (!showEdges) return;
  var g = item.geometry;
  var ep = item.edge_points;
  if (!g && !ep) return;

  ctx.lineWidth = Math.max(1, 2 * scale);

  // ── Outer border: continuous path using tangent points + corner arcs ──
  var tangents = g && g.edge_tangents;
  var arcs = g && g.corner_arcs;
  if (tangents && arcs) {
    ctx.strokeStyle = '#3fb950cc';
    ctx.beginPath();
    // Order: top → TR arc → right → BR arc → bottom → BL arc → left → TL arc → close
    var edgeOrder = [
      { edge: 'top',    arc: 'TR', arcAfter: true  },
      { edge: 'right',  arc: 'BR', arcAfter: true  },
      { edge: 'bottom', arc: 'BL', arcAfter: true  },
      { edge: 'left',   arc: 'TL', arcAfter: true  },
    ];
    var started = false;
    for (var i = 0; i < edgeOrder.length; i++) {
      var eo = edgeOrder[i];
      var ed = tangents[eo.edge];
      if (!ed || !ed.start || !ed.end) continue;
      var sx = offX + ed.start[0] * scale;
      var sy = offY + ed.start[1] * scale;
      var ex = offX + ed.end[0] * scale;
      var ey = offY + ed.end[1] * scale;
      if (!started) { ctx.moveTo(sx, sy); started = true; }
      else { ctx.lineTo(sx, sy); }
      ctx.lineTo(ex, ey);
      // Draw corner arc after this edge
      if (eo.arcAfter) {
        var arc = arcs[eo.arc];
        if (arc && arc.center) {
          var cx = offX + arc.center[0] * scale;
          var cy = offY + arc.center[1] * scale;
          var arcR = arc.radius * scale;
          // Compute arc start/end points on the circle
          var ax1 = arc.center[0] + arc.radius * Math.cos(arc.startAngle);
          var ay1 = arc.center[1] + arc.radius * Math.sin(arc.startAngle);
          var ax2 = arc.center[0] + arc.radius * Math.cos(arc.endAngle);
          var ay2 = arc.center[1] + arc.radius * Math.sin(arc.endAngle);
          // Match: does arc.startAngle point match edge end, or arc.endAngle?
          var distStart = Math.hypot(ed.end[0]-ax1, ed.end[1]-ay1);
          var distEnd = Math.hypot(ed.end[0]-ax2, ed.end[1]-ay2);
          var a1, a2;
          if (distStart < distEnd) {
            a1 = arc.startAngle; a2 = arc.endAngle;
          } else {
            a1 = arc.endAngle; a2 = arc.startAngle;
          }
          // Pick shorter sweep
          var cwSpan = ((a2 - a1) + 2 * Math.PI * 4) % (2 * Math.PI);
          var ccwSpan = ((a1 - a2) + 2 * Math.PI * 4) % (2 * Math.PI);
          ctx.arc(cx, cy, arcR, a1, a2, ccwSpan < cwSpan);
        }
      }
    }
    ctx.closePath();
    ctx.stroke();
  } else if (ep && ep.outer) {
    // Fallback: draw outer polylines if no tangent/arc data
    ctx.strokeStyle = '#3fb950cc';
    drawPolyline(ctx, ep.outer, scale, offX, offY);
  }

  // ── Inner border: annotation polylines extended to fitted-line corner intersections ──
  if (ep && ep.inner) {
    ctx.strokeStyle = '#e3b341cc';
    // Compute inner corner intersections from fitted lines
    var fl = {};
    for (var ename in ep.inner) {
      if (ep.inner[ename].fitted_line) fl[ename] = ep.inner[ename].fitted_line;
    }
    function lineIntersect(l1, l2) {
      // l = [a, b, c] representing ax + by + c = 0
      var det = l1[0]*l2[1] - l1[1]*l2[0];
      if (Math.abs(det) < 1e-10) return null;
      return [(l1[1]*l2[2] - l2[1]*l1[2]) / det, (l2[0]*l1[2] - l1[0]*l2[2]) / det];
    }
    var innerCorners = {};
    if (fl.top && fl.left) innerCorners.tl = lineIntersect(fl.top, fl.left);
    if (fl.top && fl.right) innerCorners.tr = lineIntersect(fl.top, fl.right);
    if (fl.bottom && fl.right) innerCorners.br = lineIntersect(fl.bottom, fl.right);
    if (fl.bottom && fl.left) innerCorners.bl = lineIntersect(fl.bottom, fl.left);
    // Draw: corner → polyline → corner → polyline → ...
    var innerOrder = [
      { corner: 'tl', edge: 'top' },
      { corner: 'tr', edge: 'right' },
      { corner: 'br', edge: 'bottom' },
      { corner: 'bl', edge: 'left' },
    ];
    ctx.beginPath();
    var started = false;
    for (var i = 0; i < innerOrder.length; i++) {
      var io = innerOrder[i];
      var cp = innerCorners[io.corner];
      var pts = ep.inner[io.edge] && ep.inner[io.edge].points;
      if (cp) {
        var cx2 = offX + cp[0] * scale;
        var cy2 = offY + cp[1] * scale;
        if (!started) { ctx.moveTo(cx2, cy2); started = true; }
        else { ctx.lineTo(cx2, cy2); }
      }
      if (pts) {
        for (var j = 0; j < pts.length; j++) {
          ctx.lineTo(offX + pts[j][0] * scale, offY + pts[j][1] * scale);
        }
      }
    }
    ctx.closePath();
    ctx.stroke();
  }
}

function drawPolyline(ctx, edges, scale, offX, offY) {
  for (var edgeName in edges) {
    if (!edges.hasOwnProperty(edgeName)) continue;
    var pts = edges[edgeName];
    if (!pts || pts.length < 2) continue;
    ctx.beginPath();
    for (var i = 0; i < pts.length; i++) {
      var x = offX + pts[i][0] * scale;
      var y = offY + pts[i][1] * scale;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function toggleCentering() {
  showCentering = !showCentering;
  const btn = document.getElementById('centering-toggle');
  if (showCentering) { btn.classList.add('active'); } else { btn.classList.remove('active'); }
  redrawOverlays();
}

function toggleIdealBorder() {
  showIdealBorder = !showIdealBorder;
  const btn = document.getElementById('ideal-border-toggle');
  if (showIdealBorder) { btn.classList.add('active'); } else { btn.classList.remove('active'); }
  redrawOverlays();
}

function toggleCardImage() {
  showCardImage = !showCardImage;
  const btn = document.getElementById('card-image-toggle');
  if (showCardImage) { btn.classList.add('active'); } else { btn.classList.remove('active'); }
  // Grid: toggle img visibility via CSS opacity
  var imgs = document.querySelectorAll('.grid-card-thumb img');
  for (var i = 0; i < imgs.length; i++) {
    imgs[i].style.opacity = showCardImage ? '' : '0';
  }
  // Detail: redraw main canvas (skip drawImage when hidden)
  if (detailState && detailState.imgW) {
    var mctx = detailState.mainCanvas.getContext('2d');
    mctx.clearRect(0, 0, detailState.imgW, detailState.imgH);
    if (showCardImage) {
      mctx.drawImage(detailState.img, 0, 0);
    }
  }
}

function toggleEdges() {
  showEdges = !showEdges;
  const btn = document.getElementById('edges-toggle');
  if (showEdges) { btn.classList.add('active'); } else { btn.classList.remove('active'); }
  redrawOverlays();
}

function toggleWhitening() {
  showWhitening = !showWhitening;
  const btn = document.getElementById('whitening-toggle');
  if (showWhitening) { btn.classList.add('active'); } else { btn.classList.remove('active'); }
  redrawOverlays();
}

function onClusterChange() {
  var val = parseInt(document.getElementById('cluster-slider').value);
  clusterThreshold = val / 100;
  document.getElementById('cluster-val').textContent = val + '%';
  redrawOverlays();
}

// ── Whitening triangle markers ──
// Draws triangles outside the card edge pointing inward at each whitening spot.
// Edge regions: perpendicular to the edge. Corner regions: radial from corner.
function drawWhiteningTriangles(ctx, item, scale, offX, offY, arMax) {
  if (!showWhitening) return;
  if (!item.dots || !item.dots.length) return;
  if (!item.geometry || !item.geometry.corners) return;
  if (!arMax || arMax <= 0) arMax = 0.0002;

  var corners = item.geometry.corners;
  var tl = corners.tl, tr = corners.tr, br = corners.br, bl = corners.bl;
  if (!tl || !tr || !br || !bl) return;

  var ccx = (tl[0]+tr[0]+br[0]+bl[0])/4;
  var ccy = (tl[1]+tr[1]+br[1]+bl[1])/4;

  function norm(x, y) {
    var l = Math.hypot(x, y);
    if (l < 1e-10) return [0, 0];
    return [x/l, y/l];
  }

  function projectOnSegment(px, py, ax, ay, bx, by) {
    var dx = bx - ax, dy = by - ay;
    var len2 = dx*dx + dy*dy;
    if (len2 < 1e-10) return [ax, ay];
    var t = ((px-ax)*dx + (py-ay)*dy) / len2;
    t = Math.max(0, Math.min(1, t));
    return [ax + t*dx, ay + t*dy];
  }

  var edges = {
    top: { a: tl, b: tr },
    right: { a: tr, b: br },
    bottom: { a: bl, b: br },
    left: { a: tl, b: bl },
  };
  var cornerPts = { TL: tl, TR: tr, BR: br, BL: bl };
  var EDGE_REGIONS = ['top', 'right', 'bottom', 'left'];
  var CORNER_REGIONS = ['TL', 'TR', 'BR', 'BL'];

  // Fixed triangle size — scaled to card width for consistent visuals
  var cardW = item.geometry.card_width_px || 1000;
  var triLen = cardW * 0.05;  // length ~5% of card width
  var halfBase = cardW * 0.020; // base width ~2% of card width

  // Color scale: gray (least severe) → white (most severe)
  // areaRatio range: ~0.00001 to ~0.00017, ceiling at 0.0002
  var AR_MAX = arMax;

  // Adjacent region pairs — allow merging across neighbors
  var ADJACENT = {
    top: ['TL', 'TR'], right: ['TR', 'BR'], bottom: ['BL', 'BR'], left: ['TL', 'BL'],
    TL: ['top', 'left'], TR: ['top', 'right'], BR: ['right', 'bottom'], BL: ['left', 'bottom'],
  };

  // ── Cluster nearby spots within same or adjacent regions ──
  var mergeDist = cardW * clusterThreshold;
  var used = {};
  var clusters = [];
  for (var i = 0; i < item.dots.length; i++) {
    if (used[i]) continue;
    var d = item.dots[i];
    var group = [d];
    used[i] = true;
    for (var j = i + 1; j < item.dots.length; j++) {
      if (used[j]) continue;
      var d2 = item.dots[j];
      // Same region or adjacent region
      if (d2.region !== d.region) {
        var adj = ADJACENT[d.region] || [];
        if (adj.indexOf(d2.region) < 0) continue;
      }
      var dist = Math.hypot(d2.x - d.x, d2.y - d.y);
      if (dist <= mergeDist) {
        group.push(d2);
        used[j] = true;
      }
    }
    // Merge cluster: area-weighted position (center leans toward largest spot), sum areaRatio
    var sumAr = 0, wcx = 0, wcy = 0;
    for (var k = 0; k < group.length; k++) {
      var ar = group[k].areaRatio || 0;
      sumAr += ar;
      wcx += group[k].x * ar;
      wcy += group[k].y * ar;
    }
    // Weighted centroid; fall back to simple average if all areaRatios are ~0
    if (sumAr > 1e-10) {
      wcx /= sumAr;
      wcy /= sumAr;
    } else {
      wcx /= group.length;
      wcy /= group.length;
    }
    // Find region of largest spot in cluster (for triangle direction)
    var maxAr = 0, maxRegion = d.region;
    for (var k = 0; k < group.length; k++) {
      if ((group[k].areaRatio || 0) > maxAr) {
        maxAr = group[k].areaRatio || 0;
        maxRegion = group[k].region;
      }
    }
    clusters.push({
      x: wcx, y: wcy,
      region: maxRegion,
      areaRatio: sumAr,
      count: group.length,
    });
  }

  for (var ci = 0; ci < clusters.length; ci++) {
    var dot = clusters[ci];
    var apex, outDir, edgeDir;

    if (EDGE_REGIONS.indexOf(dot.region) >= 0) {
      var e = edges[dot.region];
      apex = projectOnSegment(dot.x, dot.y, e.a[0], e.a[1], e.b[0], e.b[1]);
      var edx = e.b[0] - e.a[0], edy = e.b[1] - e.a[1];
      edgeDir = norm(edx, edy);
      var n1x = -edy, n1y = edx;
      var n2x = edy, n2y = -edx;
      var toCx = ccx - apex[0], toCy = ccy - apex[1];
      if (n1x * toCx + n1y * toCy > 0) {
        outDir = norm(n2x, n2y);
      } else {
        outDir = norm(n1x, n1y);
      }
    } else if (CORNER_REGIONS.indexOf(dot.region) >= 0) {
      var arc = item.geometry.corner_arcs && item.geometry.corner_arcs[dot.region];
      if (arc) {
        var angle = Math.atan2(dot.y - arc.center[1], dot.x - arc.center[0]);
        apex = [arc.center[0] + arc.radius * Math.cos(angle), arc.center[1] + arc.radius * Math.sin(angle)];
      } else {
        apex = cornerPts[dot.region];
      }
      outDir = norm(apex[0] - arc.center[0], apex[1] - arc.center[1]);
      edgeDir = [-outDir[1], outDir[0]];
    } else {
      continue;
    }

    // Color: lerp yellow-gold(255,210,40) → red(248,81,73) by areaRatio
    var t = Math.min(1, (dot.areaRatio || 0) / AR_MAX);
    var r = Math.round(255 + (248 - 255) * t);
    var g = Math.round(210 + (81 - 210) * t);
    var b = Math.round(40 + (73 - 40) * t);
    ctx.fillStyle = 'rgb(' + r + ',' + g + ',' + b + ')';

    var ax = apex[0], ay = apex[1];
    var b1x = ax + outDir[0] * triLen + edgeDir[0] * halfBase;
    var b1y = ay + outDir[1] * triLen + edgeDir[1] * halfBase;
    var b2x = ax + outDir[0] * triLen - edgeDir[0] * halfBase;
    var b2y = ay + outDir[1] * triLen - edgeDir[1] * halfBase;

    ax = offX + ax * scale; ay = offY + ay * scale;
    b1x = offX + b1x * scale; b1y = offY + b1y * scale;
    b2x = offX + b2x * scale; b2y = offY + b2y * scale;

    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(b1x, b1y);
    ctx.lineTo(b2x, b2y);
    ctx.closePath();
    ctx.fill();
  }
}

function redrawOverlays() {
  if (document.getElementById('detail-view').classList.contains('active')) {
    if (detailState) renderDetailOverlay();
  } else {
    allData.forEach(function(item) {
      var container = document.getElementById('thumb-' + item.txid);
      if (container) {
        var img = container.querySelector('img');
        if (img && img.complete && img.naturalWidth > 0) renderThumbDots(item.txid);
      }
    });
  }
}

// ── Grid view ──
function renderGrid() {
  const sortSel = document.getElementById('sort-select');
  const sideSel = document.getElementById('side-filter');
  const sortBy = sortSel ? sortSel.value : 'cleanest';
  const sideFilter = 'front';

  let items = allData.filter(item => {
    if (sideFilter === 'both') return true;
    return item.side === sideFilter;
  });

  if (sortBy === 'cleanest') {
    items.sort((a, b) => (a.total_area_ratio || 0) - (b.total_area_ratio || 0));
  } else if (sortBy === 'worst') {
    items.sort((a, b) => (b.total_area_ratio || 0) - (a.total_area_ratio || 0));
  } else {
    items.sort((a, b) => {
      const ca = a.card_id || '', cb = b.card_id || '';
      if (ca !== cb) return ca.localeCompare(cb);
      return (a.side || '').localeCompare(b.side || '');
    });
  }

  const countEl = document.getElementById('count');
  if (countEl) countEl.textContent = items.length + ' card' + (items.length !== 1 ? 's' : '');

  if (items.length === 0) {
    document.getElementById('grid-view').innerHTML = '<div class="empty">No whitening annotations yet.</div>';
    return;
  }

  const html = '<div class="grid">' + items.map(item => {
    const isNone = item.whitening === 'none';
    const total = item.total_area_ratio || 0;
    const totalText = isNone ? 'None' : (total === 0 ? '0' : formatRatio(total));
    const pctile = isNone || total === 0 ? null : percentileRank(total);
    const rankF = isNone || total === 0 ? null : rankFraction(total);
    const rankHtml = (pctile != null && rankF != null) ? '<div class="rank">' + rankF + ' · ' + pctile + 'ile</div>' : '';
    const label = item.card_id || item.txid.slice(0, 8);
    const side = item.side || '';
    return '<div class="grid-card' + (isNone ? ' none' : '') + '" onclick="showDetail(\\''+item.txid+'\\')">' +
      '<div class="grid-card-thumb" id="thumb-' + item.txid + '">' +
        '<img src="/api/image/' + item.txid + '" onload="renderThumbDots(\\''+item.txid+'\\')" />' +
      '</div>' +
      '<div class="grid-card-info">' +
        '<div class="card-id">' + label + '</div>' +
        '<div class="side">' + side + '</div>' +
        '<div class="total">' + totalText + '</div>' +
        rankHtml +
        '<div class="spots">' + item.spot_count + ' spot' + (item.spot_count !== 1 ? 's' : '') + '</div>' +
      '</div>' +
    '</div>';
  }).join('') + '</div>' +
  '<div class="scale-note">Triangles point inward from outside the card edge. Color = severity (yellow → red).</div>' +
  '<div class="tri-legend"><span>less</span><div class="gradient"></div><span>more</span></div>';

  document.getElementById('grid-view').innerHTML = html;
}

// ── Render dots on a thumbnail ──
function renderThumbDots(txid) {
  const item = allData.find(i => i.txid === txid);
  if (!item) return;
  const hasDots = item.dots && item.dots.length > 0 && showWhitening;
  const hasCentering = showCentering && item.centering && item.geometry && item.geometry.corners;
  const hasIdealBorder = showIdealBorder && item.geometry && item.geometry.corners;
  const hasEdges = showEdges && item.edge_points;
  if (!hasDots && !hasCentering && !hasIdealBorder && !hasEdges) return;

  const container = document.getElementById('thumb-' + txid);
  if (!container) return;
  const img = container.querySelector('img');
  if (!img) return;

  let canvas = container.querySelector('canvas');
  if (!canvas) {
    canvas = document.createElement('canvas');
    container.appendChild(canvas);
  }

  const dispW = container.clientWidth;
  const dispH = container.clientHeight;
  const imgW = item.image_width_px || img.naturalWidth;
  const imgH = item.image_height_px || img.naturalHeight;

  canvas.width = dispW;
  canvas.height = dispH;

  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, dispW, dispH);

  // Scale from image pixels to display pixels
  // Image uses object-fit: contain — whole image visible, letterboxed
  const imgRatio = imgW / imgH;
  const boxRatio = dispW / dispH;
  let scale, offX = 0, offY = 0;
  if (imgRatio > boxRatio) {
    scale = dispW / imgW;
    offY = (dispH - imgH * scale) / 2;
  } else {
    scale = dispH / imgH;
    offX = (dispW - imgW * scale) / 2;
  }

  // Draw whitening triangles (outside edge, pointing inward)
  if (hasDots) {
    drawWhiteningTriangles(ctx, item, scale, offX, offY, globalArMax);
  }

  // Draw centering offset bands
  drawCenteringBands(ctx, item, scale, offX, offY);
  // Draw ideal border outline
  drawIdealBorder(ctx, item, scale, offX, offY);
  drawEdgeAnnotations(ctx, item, scale, offX, offY);
}

// ── Detail view (zoom/pan canvas like spotter) ──
let detailState = null;

async function showDetail(txid) {
  currentTxid = txid;
  location.hash = txid;

  document.getElementById('nav-grid').classList.remove('active');
  document.getElementById('nav-detail').classList.add('active');
  document.getElementById('grid-view').classList.remove('active');
  document.getElementById('detail-view').classList.add('active');

  document.getElementById('detail-view').innerHTML = '<div class="empty">Loading…</div>';

  try {
    const res = await fetch('/api/annotation?txid=' + txid);
    const item = await res.json();

    const label = item.card_id || txid.slice(0, 8);
    const side = item.side || '';
    const isNone = item.whitening === 'none';
    const total = item.total_area_ratio || 0;
    const totalText = isNone ? 'None' : (total === 0 ? '0' : formatRatio(total));
    const pctile = isNone || total === 0 ? null : percentileRank(total);
    const rankF = isNone || total === 0 ? null : rankFraction(total);
    const rankHtml = (pctile != null && rankF != null) ? 'rank ' + rankF + ' · ' + pctile + 'ile' : '';

    let spotsHtml = '';
    if (item.spots && item.spots.length > 0) {
      spotsHtml = '<div class="spot-list">' +
        item.spots.filter(s => s.areaRatio && s.areaRatio >= 0.000001).sort((a,b) => (b.areaRatio||0)-(a.areaRatio||0)).map(s =>
          '<div class="spot-item"><span class="spot-dot"></span><span class="region">' + s.region + '</span><span class="ratio">' + formatRatio(s.areaRatio) + '</span></div>'
        ).join('') + '</div>';
    }

    const geomHtml = item.geometry ? 
      '<div class="stat"><span class="label">Card size</span><span class="val">' + item.geometry.card_width_px + '×' + item.geometry.card_height_px + ' px</span></div>' +
      '<div class="stat"><span class="label">Card area</span><span class="val">' + item.geometry.card_area_px.toLocaleString() + ' px²</span></div>'
      : '';

    // Centering info for sidebar
    var centeringHtml = '';
    if (item.centering) {
      var c = item.centering;
      var oxArrow = c.offset_x < 0 ? '\u2190' : (c.offset_x > 0 ? '\u2192' : '\u00b7');
      var oyArrow = c.offset_y < 0 ? '\u2191' : (c.offset_y > 0 ? '\u2193' : '\u00b7');
      var oxVal = Math.abs(c.offset_x).toFixed(1) + '%';
      var oyVal = Math.abs(c.offset_y).toFixed(1) + '%';
      // Bar width: 10% offset = full half-bar (50%)
      var oxPct = Math.min(50, Math.abs(c.offset_x) * 5);
      var oyPct = Math.min(50, Math.abs(c.offset_y) * 5);
      var oxSide = c.offset_x < 0 ? 'right:50%' : 'left:50%';
      var oySide = c.offset_y < 0 ? 'right:50%' : 'left:50%';
      centeringHtml = '<div class="centering-info">' +
        '<h3>Centering</h3>' +
        '<div class="stat"><span class="label">L / R</span><span class="val">' + c.left.toFixed(1) + ' / ' + c.right.toFixed(1) + '</span></div>' +
        '<div class="stat"><span class="label">T / B</span><span class="val">' + c.top.toFixed(1) + ' / ' + c.bottom.toFixed(1) + '</span></div>' +
        '<div class="offset-bar"><span class="label">Offset X</span>' +
          '<div class="bar-container"><div class="bar-center"></div>' +
          '<div class="bar-fill" style="background:#da3633;' + oxSide + ';width:' + oxPct + '%"></div></div>' +
          '<span class="val">' + oxArrow + ' ' + oxVal + '</span></div>' +
        '<div class="offset-bar"><span class="label">Offset Y</span>' +
          '<div class="bar-container"><div class="bar-center"></div>' +
          '<div class="bar-fill" style="background:#da3633;' + oySide + ';width:' + oyPct + '%"></div></div>' +
          '<span class="val">' + oyArrow + ' ' + oyVal + '</span></div>' +
        '</div>';
    }

    document.getElementById('detail-view').innerHTML =
      '<div class="detail-header">' +
        '<button class="back-btn" onclick="showGrid()">← Grid</button>' +
        '<h2>' + label + '</h2>' +
        '<span class="meta">' + side + ' · ' + txid.slice(0,12) + '…</span>' +
      '</div>' +
      '<div class="detail-toolbar">' +
        '<button onclick="detailZoomOut()">−</button>' +
        '<span class="zoom-val" id="detail-zoom-val">100%</span>' +
        '<button onclick="detailZoomIn()">+</button>' +
        '<button onclick="detailZoomFit()">Fit</button>' +
        '<span style="color:#6e7681;font-size:11px;margin-left:8px">Scroll to zoom · drag to pan</span>' +
      '</div>' +
      '<div class="detail-body">' +
        '<div class="detail-canvas-area" id="detail-canvas-area">' +
          '<div class="detail-canvas-wrap" id="detail-canvas-wrap">' +
            '<canvas id="detail-main-canvas"></canvas>' +
            '<canvas id="detail-overlay-canvas" class="overlay-canvas"></canvas>' +
          '</div>' +
        '</div>' +
        '<div class="detail-sidebar">' +
          '<h3>Summary</h3>' +
          '<div class="stat"><span class="label">Total whitening</span><span class="val" style="color:#e94560;font-weight:600">' + totalText + '</span></div>' +
          (rankHtml ? '<div class="stat"><span class="label">Rank</span><span class="val">' + rankHtml + '</span></div>' : '') +
          '<div class="stat"><span class="label">Spots</span><span class="val">' + item.spot_count + '</span></div>' +
          '<div class="stat"><span class="label">Side</span><span class="val">' + side + '</span></div>' +
          geomHtml +
          centeringHtml +
          spotsHtml +
        '</div>' +
      '</div>';

    // Setup zoom/pan
    detailState = {
      item,
      img: new Image(),
      imgW: 0, imgH: 0,
      zoom: 1, panX: 0, panY: 0,
      isPanning: false, panOrigin: null,
      mainCanvas: document.getElementById('detail-main-canvas'),
      overlayCanvas: document.getElementById('detail-overlay-canvas'),
      canvasArea: document.getElementById('detail-canvas-area'),
      canvasWrap: document.getElementById('detail-canvas-wrap'),
    };

    detailState.img.onload = () => {
      detailState.imgW = detailState.img.naturalWidth;
      detailState.imgH = detailState.img.naturalHeight;
      detailState.mainCanvas.width = detailState.imgW;
      detailState.mainCanvas.height = detailState.imgH;
      detailState.overlayCanvas.width = detailState.imgW;
      detailState.overlayCanvas.height = detailState.imgH;
      const mctx = detailState.mainCanvas.getContext('2d');
      if (showCardImage) {
        mctx.drawImage(detailState.img, 0, 0);
      }
      renderDetailOverlay();
      detailZoomFit();
    };
    detailState.img.src = '/api/image/' + txid;

    // Wire up events
    const area = detailState.canvasArea;
    area.addEventListener('mousedown', detailMouseDown);
    window.addEventListener('mousemove', detailMouseMove);
    window.addEventListener('mouseup', detailMouseUp);
    area.addEventListener('wheel', detailWheel, { passive: false });
    window.addEventListener('resize', () => { if (detailState) detailZoomFit(); });

  } catch (e) {
    document.getElementById('detail-view').innerHTML = '<div class="empty">Error: ' + e.message + '</div>';
  }
}

function detailApplyTransform() {
  if (!detailState) return;
  detailState.canvasWrap.style.transform = 'translate(' + detailState.panX + 'px,' + detailState.panY + 'px) scale(' + detailState.zoom + ')';
  const el = document.getElementById('detail-zoom-val');
  if (el) el.textContent = Math.round(detailState.zoom * 100) + '%';
}

function detailZoomFit() {
  if (!detailState || !detailState.imgW) return;
  const area = detailState.canvasArea;
  const maxW = area.clientWidth - 40;
  const maxH = area.clientHeight - 40;
  detailState.zoom = Math.min(maxW / detailState.imgW, maxH / detailState.imgH, 1);
  detailState.panX = (area.clientWidth - detailState.imgW * detailState.zoom) / 2;
  detailState.panY = (area.clientHeight - detailState.imgH * detailState.zoom) / 2;
  detailApplyTransform();
}

function detailZoomTo(newZoom, cx, cy) {
  if (!detailState) return;
  const imgX = (cx - detailState.panX) / detailState.zoom;
  const imgY = (cy - detailState.panY) / detailState.zoom;
  detailState.zoom = Math.max(0.05, Math.min(50, newZoom));
  detailState.panX = cx - imgX * detailState.zoom;
  detailState.panY = cy - imgY * detailState.zoom;
  detailApplyTransform();
}

function detailZoomIn() {
  if (!detailState) return;
  const area = detailState.canvasArea;
  detailZoomTo(detailState.zoom * 1.3, area.clientWidth/2, area.clientHeight/2);
}

function detailZoomOut() {
  if (!detailState) return;
  const area = detailState.canvasArea;
  detailZoomTo(detailState.zoom / 1.3, area.clientWidth/2, area.clientHeight/2);
}

function detailMouseDown(e) {
  if (!detailState) return;
  e.preventDefault();
  detailState.isPanning = true;
  detailState.panOrigin = { x: e.clientX, y: e.clientY, panX: detailState.panX, panY: detailState.panY };
}

function detailMouseMove(e) {
  if (!detailState || !detailState.isPanning || !detailState.panOrigin) return;
  detailState.panX = detailState.panOrigin.panX + (e.clientX - detailState.panOrigin.x);
  detailState.panY = detailState.panOrigin.panY + (e.clientY - detailState.panOrigin.y);
  detailApplyTransform();
}

function detailMouseUp() {
  if (detailState) { detailState.isPanning = false; detailState.panOrigin = null; }
}

function detailWheel(e) {
  if (!detailState) return;
  e.preventDefault();
  const rect = detailState.canvasArea.getBoundingClientRect();
  detailZoomTo(detailState.zoom * (e.deltaY < 0 ? 1.15 : 1/1.15), e.clientX - rect.left, e.clientY - rect.top);
}

function renderDetailOverlay() {
  if (!detailState || !detailState.item) return;
  const ctx = detailState.overlayCanvas.getContext('2d');
  ctx.clearRect(0, 0, detailState.overlayCanvas.width, detailState.overlayCanvas.height);

  // Draw whitening triangles
  drawWhiteningTriangles(ctx, detailState.item, 1, 0, 0, globalArMax);

  // Draw centering offset bands (scale=1, no offset — canvas is in image pixel space)
  drawCenteringBands(ctx, detailState.item, 1, 0, 0);
  drawIdealBorder(ctx, detailState.item, 1, 0, 0);
  drawEdgeAnnotations(ctx, detailState.item, 1, 0, 0);
}

function showGrid() {
  location.hash = '';
  currentTxid = null;
  document.getElementById('nav-grid').classList.add('active');
  document.getElementById('nav-detail').classList.remove('active');
  document.getElementById('grid-view').classList.add('active');
  document.getElementById('detail-view').classList.remove('active');
}

function showDetailFromHash() {
  if (location.hash) {
    showDetail(location.hash.slice(1));
  } else if (allData.length > 0) {
    showDetail(allData[0].txid);
  }
}

window.addEventListener('hashchange', () => {
  if (location.hash) {
    showDetail(location.hash.slice(1));
  } else {
    showGrid();
  }
});

loadData();`;
