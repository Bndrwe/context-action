import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";

export const MARKER = "<!-- context-visual-diff -->";
export const DEFAULT_API = "https://api.context.dev/v1";

// ---------- Context.dev ----------

export class ContextDev {
  constructor({ apiKey, baseUrl = DEFAULT_API, fetchImpl = fetch, headers = {}, viewport, waitFor = 1500 }) {
    if (!apiKey) throw new Error("A Context.dev API key is required for screenshots. Get a free one at context.dev (no card needed).");
    Object.assign(this, { apiKey, baseUrl: baseUrl.replace(/\/$/, ""), fetch: fetchImpl, headers, viewport, waitFor });
  }

  // One scrape gives us both the full-page screenshot and the page text.
  async capture(url) {
    const body = {
      url,
      formats: { screenshot: true, markdown: true },
      screenshotParams: { area: "fullPage", format: "png" },
      markdownParams: { includeLinks: false },
      sharedParams: {
        waitFor: this.waitFor,
        dismissCookies: true,
        dismissPopups: true,
        ...(this.viewport ? { viewport: this.viewport } : {}),
        ...(Object.keys(this.headers).length ? { headers: this.headers } : {}),
      },
      maxAgeMs: 0, // previews change; never use a cached capture
      timeoutOpts: { milliseconds: 60000 },
    };
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetch(`${this.baseUrl}/web/scrape`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 429 && attempt < 3) {
        await new Promise((r) => setTimeout(r, Math.min(30, Number(res.headers.get("retry-after")) || 5) * 1000));
        continue;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const hint = { 401: "check your API key", 402: "out of Context.dev credits", 400: "the URL must be publicly reachable" }[res.status];
        throw new Error(`Context.dev ${res.status}${json.error_code ? ` ${json.error_code}` : ""}${hint ? ` (${hint})` : ""}`);
      }
      const shot = json.screenshot || {};
      if (!shot.success || !shot.data) throw new Error(`screenshot failed: ${shot.error_code || shot.message || "no data"}`);
      return {
        png: Buffer.from(shot.data.split(",")[1], "base64"),
        markdown: json.markdown?.success ? json.markdown.data : null,
        credits: json.key_metadata?.credits_consumed ?? null,
      };
    }
  }
}

// ---------- Image diff ----------

function pad(png, w, h) {
  if (png.width === w && png.height === h) return png;
  const out = new PNG({ width: w, height: h });
  out.data.fill(255);
  PNG.bitblt(png, out, 0, 0, png.width, png.height, 0, 0);
  return out;
}

export function diffImages(beforeBuf, afterBuf, { cell = 32, maxCrop = 700, margin = 80, minWidth = 800 } = {}) {
  const a = PNG.sync.read(beforeBuf);
  const b = PNG.sync.read(afterBuf);
  const w = Math.max(a.width, b.width);
  const h = Math.max(a.height, b.height);
  const A = pad(a, w, h), B = pad(b, w, h);
  const mask = new PNG({ width: w, height: h });
  const changed = pixelmatch(A.data, B.data, mask.data, w, h, { threshold: 0.1, includeAA: false, diffMask: true, diffColor: [255, 0, 0], aaColor: [0, 0, 0] });
  const regions = findRegions(mask, cell);
  const crop = cropWindow(regions, w, h, { maxCrop, margin, minWidth });
  return {
    percent: (changed / (w * h)) * 100,
    changedPixels: changed,
    heightChange: b.height - a.height,
    regions,
    crop,
    before: renderCrop(A, crop, regions),
    after: renderCrop(B, crop, regions),
  };
}

// Group changed pixels into boxes: count per grid cell, then join neighbouring cells.
export function findRegions(mask, cell = 32) {
  const { width: w, height: h, data } = mask;
  const cw = Math.ceil(w / cell), ch = Math.ceil(h / cell);
  const counts = new Uint32Array(cw * ch);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    if (data[i + 3] && data[i] === 255 && data[i + 1] === 0) counts[((y / cell) | 0) * cw + ((x / cell) | 0)]++;
  }
  const hot = counts.map((c) => (c > cell * cell * 0.01 ? 1 : 0));
  const seen = new Uint8Array(cw * ch), out = [];
  for (let start = 0; start < hot.length; start++) {
    if (!hot[start] || seen[start]) continue;
    let x0 = cw, y0 = ch, x1 = 0, y1 = 0, n = 0;
    const stack = [start]; seen[start] = 1;
    while (stack.length) {
      const k = stack.pop(), cx = k % cw, cy = (k / cw) | 0; n++;
      x0 = Math.min(x0, cx); x1 = Math.max(x1, cx); y0 = Math.min(y0, cy); y1 = Math.max(y1, cy);
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const nx = cx + dx, ny = cy + dy, nk = ny * cw + nx;
        if (nx >= 0 && ny >= 0 && nx < cw && ny < ch && hot[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk); }
      }
    }
    if (n >= 2) out.push({ x: x0 * cell, y: y0 * cell, w: Math.min(w, (x1 + 1) * cell) - x0 * cell, h: Math.min(h, (y1 + 1) * cell) - y0 * cell });
  }
  return out.sort((p, q) => p.y - q.y || p.x - q.x);
}

// Crop to the first change on the page (plus nearby ones), with some context, so it's readable at comment size.
export function cropWindow(regions, w, h, { maxCrop = 700, margin = 80, minWidth = 800 } = {}) {
  if (!regions.length) return { x: 0, y: 0, w, h: Math.min(h, maxCrop) };
  const y = Math.max(0, regions[0].y - margin);
  const near = regions.filter((r) => r.y < y + maxCrop);
  const end = Math.max(...near.map((r) => r.y + r.h + margin));
  let x0 = Math.max(0, Math.min(...near.map((r) => r.x)) - margin);
  let x1 = Math.min(w, Math.max(...near.map((r) => r.x + r.w)) + margin);
  if (x1 - x0 < minWidth) { const c = (x0 + x1) / 2; x0 = Math.max(0, Math.round(c - minWidth / 2)); x1 = Math.min(w, x0 + minWidth); x0 = Math.max(0, x1 - minWidth); }
  return { x: x0, y, w: x1 - x0, h: Math.min(h - y, maxCrop, Math.max(end - y, 240)) };
}

function renderCrop(img, crop, regions) {
  const out = new PNG({ width: crop.w, height: crop.h });
  PNG.bitblt(img, out, crop.x, crop.y, crop.w, crop.h, 0, 0);
  const t = Math.max(3, Math.round(crop.w / 400));
  const set = (x, y) => { if (x >= 0 && y >= 0 && x < out.width && y < out.height) { const i = (y * out.width + x) * 4; out.data[i] = 235; out.data[i + 1] = 40; out.data[i + 2] = 90; out.data[i + 3] = 255; } };
  for (const r of regions) {
    const y0 = r.y - crop.y, y1 = y0 + r.h, x0 = r.x - crop.x, x1 = x0 + r.w;
    if (y1 < 0 || y0 > crop.h) continue;
    if (y0 <= 0 && x0 <= 0 && y1 >= crop.h && x1 >= crop.w) continue; // whole view changed: a frame adds nothing
    for (let k = 0; k < t; k++) {
      for (let x = x0; x < x1; x++) { set(x, y0 + k); set(x, y1 - 1 - k); }
      for (let y = y0; y < y1; y++) { set(x0 + k, y); set(x1 - 1 - k, y); }
    }
  }
  return PNG.sync.write(out);
}

// ---------- Text diff (line-level LCS, fine for page-sized text) ----------

export function textDiff(before, after, maxLines = 25) {
  const norm = (t) => (t || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const A = norm(before), B = norm(after);
  if (A.length * B.length > 4_000_000) return { added: null, removed: null, lines: [] };
  const dp = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const lines = [];
  let i = 0, j = 0, added = 0, removed = 0;
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) { i++; j++; }
    else if (i < A.length && (j >= B.length || dp[i + 1][j] >= dp[i][j + 1])) { lines.push(`- ${A[i++]}`); removed++; }
    else { lines.push(`+ ${B[j++]}`); added++; }
  }
  return { added, removed, lines: lines.slice(0, maxLines), truncated: lines.length > maxLines };
}

// ---------- Pages ----------

export function parsePages(text) {
  return String(text || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}

// Map changed Next.js files to routes. Dynamic segments are skipped since we can't guess their values.
export function nextRoutesFromFiles(files) {
  const routes = new Set();
  for (const f of files) {
    let m = f.match(/^(?:src\/)?app\/(.*?)\/?(?:page)\.(?:tsx|jsx|ts|js|mdx|md)$/) || f.match(/^(?:src\/)?app\/(page)\.(?:tsx|jsx|ts|js|mdx|md)$/);
    if (m) {
      const segs = (m[1] === "page" ? "" : m[1]).split("/").filter(Boolean).filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@"));
      if (segs.some((s) => s.startsWith("["))) continue;
      routes.add("/" + segs.join("/"));
      continue;
    }
    m = f.match(/^(?:src\/)?pages\/(.+)\.(?:tsx|jsx|ts|js|mdx|md)$/);
    if (m && !/^(api\/|_app|_document|_error|404|500)/.test(m[1]) && !m[1].includes("[")) {
      routes.add("/" + m[1].replace(/(^|\/)index$/, ""));
    }
  }
  return [...routes].map((r) => r.replace(/\/+$/, "") || "/");
}

export const joinUrl = (base, p) => (/^https?:\/\//.test(p) ? p : base.replace(/\/+$/, "") + "/" + p.replace(/^\/+/, ""));
export const slug = (p) => (p.replace(/^https?:\/\//, "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "home").slice(0, 80);

// ---------- Report ----------

export function buildReport(results, { threshold, baseUrl, previewUrl, credits }) {
  const changed = results.filter((r) => !r.error && r.diff.percent >= threshold);
  const same = results.filter((r) => !r.error && r.diff.percent < threshold);
  const errors = results.filter((r) => r.error);
  const L = [MARKER, "## Visual changes", ""];
  if (!results.length) {
    L.push("No pages to compare. Set `pages`, or turn on `detect-pages` for a Next.js app.");
    return L.join("\n");
  }
  L.push(
    changed.length
      ? `**${changed.length} of ${results.length}** page${results.length > 1 ? "s" : ""} look different on the preview compared with production.`
      : `No visual changes on ${results.length - errors.length} page${results.length - errors.length === 1 ? "" : "s"}. ✅`,
    "",
    `<sub>${baseUrl} → ${previewUrl}</sub>`,
    ""
  );
  for (const r of changed) {
    const t = r.text;
    L.push(
      `### \`${r.path}\` · ${r.diff.percent.toFixed(1)}% of pixels changed${r.diff.heightChange ? ` · page ${Math.abs(r.diff.heightChange)}px ${r.diff.heightChange > 0 ? "taller" : "shorter"}` : ""}`,
      "",
      "**Production**",
      "",
      `<img src="${r.images.before}" width="100%">`,
      "",
      "**Preview**",
      "",
      `<img src="${r.images.after}" width="100%">`,
      "",
      ...(r.diff.regions ? [`<sub>${r.diff.regions.length} changed area${r.diff.regions.length === 1 ? "" : "s"} boxed${r.diff.crop?.y ? `, cropped to the first change ${r.diff.crop.y}px down the page` : ""}. Full screenshots are in the run's artifacts.</sub>`, ""] : [])
    );
    if (t && t.lines.length) {
      L.push(`<details><summary>Text changes (+${t.added} / −${t.removed} lines)</summary>`, "", "```diff", ...t.lines.map((l) => l.slice(0, 200)), ...(t.truncated ? ["…"] : []), "```", "", "</details>", "");
    }
  }
  if (same.length) L.push(`Unchanged: ${same.map((r) => `\`${r.path}\``).join(", ")}`, "");
  if (errors.length) L.push(`⚠️ Couldn't compare: ${errors.map((r) => `\`${r.path}\` (${r.error})`).join("; ")}`, "");
  L.push(`<sub>Screenshots by [Context.dev](https://context.dev)${credits ? ` · ${credits} credits used` : ""}</sub>`);
  return L.join("\n");
}
