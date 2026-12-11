import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";

export const MARKER = "<!-- context-visual-diff -->";
export const DEFAULT_API = "https://api.context.dev/v1";

// ---------- Context.dev ----------

// Runs at most n tasks at once. Shared by the production and preview clients so the whole run never has
// more than n Context.dev requests in flight (the free plan allows 2).
export function limiter(n = 2) {
  let active = 0;
  const queue = [];
  const next = () => { if (active < n && queue.length) { active++; queue.shift()(); } };
  return (fn) => new Promise((resolve, reject) => {
    queue.push(() => Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); }));
    next();
  });
}

// Add a query parameter ("name" or "name=value") so the site can switch to a screenshot mode,
// e.g. stop a live clock. Both sites get it, so it never shows up as a change.
export function withParam(url, param) {
  if (!param) return url;
  const u = new URL(url);
  const i = param.indexOf("=");
  u.searchParams.set(i < 0 ? param : param.slice(0, i), i < 0 ? "1" : param.slice(i + 1));
  return u.toString();
}

export class ContextDev {
  constructor({ apiKey, baseUrl = DEFAULT_API, fetchImpl = fetch, headers = {}, viewport, waitFor = 500, theme, param, retryMs = 5000, limit = limiter(2) }) {
    if (!apiKey) throw new Error("A Context.dev API key is required for screenshots. Get a free one at context.dev (no card needed).");
    // Every request, body included, goes through the limiter; a retry's wait happens outside it.
    const send = (...a) => limit(async () => {
      const r = await fetchImpl(...a);
      const text = await r.text().catch(() => "");
      return { ok: r.ok, status: r.status, headers: r.headers, json: async () => JSON.parse(text) };
    });
    Object.assign(this, { apiKey, baseUrl: baseUrl.replace(/\/$/, ""), fetch: send, headers, viewport, waitFor, theme, param, retryMs });
  }

  // Map URLs: every page Context.dev can find on a site.
  async mapUrls(domain, maxLinks = 100) {
    const q = new URLSearchParams({ domain, maxLinks: String(maxLinks) });
    const res = await this.fetch(`${this.baseUrl}/web/urls?${q}`, { headers: { Authorization: `Bearer ${this.apiKey}` } });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Context.dev map ${res.status}${json.error_code ? ` ${json.error_code}` : ""}`);
    return (json.urls || []).map((u) => (typeof u === "string" ? u : u.url)).filter(Boolean);
  }

  // One scrape gives us both the screenshot and the page text. `area` is "fullPage", "viewport" or
  // { selector } (one element), as in https://docs.context.dev/scrape/screenshot.
  async capture(url, { area = "fullPage" } = {}) {
    url = withParam(url, this.param);
    const body = {
      url,
      formats: { screenshot: true, markdown: true },
      screenshotParams: { area, format: "png" },
      markdownParams: { includeLinks: false },
      sharedParams: {
        waitFor: this.waitFor,
        dismissCookies: true,
        dismissPopups: true,
        ...(this.viewport ? { viewport: this.viewport } : {}),
        ...(this.theme ? { theme: this.theme } : {}),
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
      // Rate or concurrency limit (e.g. several PRs running at once on the free plan's 2 slots): back off
      // with jitter so parallel runs don't retry in lockstep.
      if (res.status === 429 && attempt < 8) {
        // Retry-After is often just 1s, which other runs sharing the key can outlast; keep backing off anyway.
        const after = Math.max(Number(res.headers.get("retry-after")) * 1000 || 0, this.retryMs * 2 ** Math.min(attempt, 3));
        await new Promise((r) => setTimeout(r, Math.min(30000, after) * (1 + Math.random())));
        continue;
      }
      // Timeouts and server errors are usually transient: retry once.
      if ((res.status === 408 || res.status >= 500) && attempt < 1) {
        await new Promise((r) => setTimeout(r, this.retryMs));
        continue;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const hint = { 401: "check your API key", 402: "out of Context.dev credits", 400: "the URL must be publicly reachable", 408: "the page took too long to load" }[res.status];
        throw new Error(`Context.dev ${res.status}${json.error_code ? ` ${json.error_code}` : ""}${hint ? ` (${hint})` : json.message ? `: ${json.message}` : ""}`);
      }
      const shot = json.screenshot || {};
      if (!shot.success || !shot.data) throw new Error(`screenshot failed: ${[shot.error_code, shot.message].filter(Boolean).join(": ") || "no data"}`);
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

// Screenshots are compared row by row first, so content that only moved down (because something above
// it grew) isn't counted as changed. Each remaining block of changed rows becomes one boxed change.
export function diffImages(beforeBuf, afterBuf, { maxCrop = 700, margin = 80, minWidth = 800, maxShots = 6, mergeGap = 40 } = {}) {
  const a = PNG.sync.read(beforeBuf);
  const b = PNG.sync.read(afterBuf);
  const w = Math.max(a.width, b.width);
  const A = pad(a, w, a.height), B = pad(b, w, b.height);
  const hunks = mergeHunks(rowDiff(rowHashes(A), rowHashes(B)), mergeGap);

  const changes = [];
  for (const h of hunks) {
    const ha = h.a1 - h.a0, hb = h.b1 - h.b0, H = Math.max(ha, hb);
    const sa = slice(A, h.a0, ha, H), sb = slice(B, h.b0, hb, H);
    const mask = new PNG({ width: w, height: H });
    const px = pixelmatch(sa.data, sb.data, mask.data, w, H, { threshold: 0.1, includeAA: false, diffMask: true, diffColor: [255, 0, 0], aaColor: [0, 0, 0] });
    if (px < 30) continue; // sub-pixel noise
    // Animations and lazy layout often move things by a few pixels. Compare blurred, shrunken copies so
    // only changes you'd notice survive, and box just those.
    const f = 6, lw = Math.ceil(w / f), lh = Math.ceil(H / f);
    const la = shrink(sa, f), lb = shrink(sb, f);
    const lmask = fuzzyDiff(la, lb, 2, 24);
    const comps = components(lmask, lw, lh, 6).filter((c) => c.n >= 3);
    if (!comps.length) continue;
    if (!ha || !hb || Math.abs(ha - hb) > 2 * f) {
      // Rows were added or removed: the whole block is the change.
      const x0 = Math.min(...comps.map((c) => c.x0)) * f, x1 = Math.min(w, (Math.max(...comps.map((c) => c.x1)) + 1) * f);
      changes.push({ x: x0, w: x1 - x0, before: { y: h.a0, h: ha }, after: { y: h.b0, h: hb }, pixels: px });
      continue;
    }
    // Same-size block: box each separate thing that changed.
    for (const c of comps) {
      const y = c.y0 * f, hh = Math.min(H, (c.y1 + 1) * f) - y, x = c.x0 * f;
      changes.push({ x, w: Math.min(w, (c.x1 + 1) * f) - x, before: { y: h.a0 + y, h: Math.max(0, Math.min(hh, ha - y)) }, after: { y: h.b0 + y, h: Math.max(0, Math.min(hh, hb - y)) }, pixels: c.n * f * f });
    }
  }
  changes.sort((p, q) => p.after.y - q.after.y || p.x - q.x);

  const area = changes.reduce((s, c) => s + c.w * Math.max(c.before.h, c.after.h, 1), 0);
  const shots = groupShots(changes, maxCrop).slice(0, maxShots).map((group) => renderShot(A, B, group, { maxCrop, margin, minWidth }));
  return {
    percent: (area / (w * Math.max(A.height, B.height))) * 100,
    heightChange: b.height - a.height,
    changes,
    shots,
    hiddenChanges: changes.length - shots.reduce((s, sh) => s + sh.count, 0),
  };
}

function rowHashes(img) {
  const { width: w, height: h, data } = img;
  const out = new Int32Array(h);
  for (let y = 0; y < h; y++) {
    let hash = 0x811c9dc5;
    for (let i = y * w * 4, end = i + w * 4; i < end; i += 4) {
      hash = Math.imul(hash ^ ((data[i] >> 3) | ((data[i + 1] >> 3) << 5) | ((data[i + 2] >> 3) << 10)), 16777619);
    }
    out[y] = hash;
  }
  return out;
}

// Myers diff over row hashes. Returns the blocks of rows that don't line up: [{a0, a1, b0, b1}].
export function rowDiff(a, b, maxD = 2500) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  if (s === ea && s === eb) return [];
  const A = a.subarray(s, ea), B = b.subarray(s, eb);
  const pairs = myers(A, B, maxD);
  if (!pairs) return [{ a0: s, a1: ea, b0: s, b1: eb }];
  const hunks = [];
  let i = 0, j = 0;
  for (const [x, y] of [...pairs, [A.length, B.length]]) {
    if (x > i || y > j) hunks.push({ a0: s + i, a1: s + x, b0: s + j, b1: s + y });
    i = x + 1; j = y + 1;
  }
  return hunks;
}

function myers(a, b, maxD) {
  const n = a.length, m = b.length, max = n + m, off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= Math.min(max, maxD); d++) {
    trace.push(v.slice(off - d, off + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, d, n, m);
    }
  }
  return null;
}

function backtrack(trace, D, n, m) {
  const pairs = [];
  let x = n, y = m;
  for (let d = D; d > 0; d--) {
    const V = trace[d], get = (k) => V[k + d], k = x - y;
    const prevK = k === -d || (k !== d && get(k - 1) < get(k + 1)) ? k + 1 : k - 1;
    const prevX = get(prevK), prevY = prevX - prevK;
    const sx = prevK === k + 1 ? prevX : prevX + 1;
    while (x > sx) { x--; y--; pairs.push([x, y]); }
    x = prevX; y = prevY;
  }
  while (x > 0 && y > 0) { x--; y--; pairs.push([x, y]); }
  return pairs.reverse();
}

function mergeHunks(hunks, gap) {
  const out = [];
  for (const h of hunks) {
    const p = out[out.length - 1];
    if (p && h.a0 - p.a1 < gap && h.b0 - p.b1 < gap) { p.a1 = h.a1; p.b1 = h.b1; } else out.push({ ...h });
  }
  return out;
}

// A pixel counts as changed only if nothing within r pixels in the other image looks like it, in both
// directions. That ignores small shifts (animations, subpixel layout) but keeps real edits.
function fuzzyDiff(a, b, r, tol) {
  const { width: w, height: h } = a, out = new Uint8Array(w * h);
  const near = (src, dst, x, y) => {
    const i = (y * w + x) * 4;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = (ny * w + nx) * 4;
      if (Math.abs(src.data[i] - dst.data[j]) + Math.abs(src.data[i + 1] - dst.data[j + 1]) + Math.abs(src.data[i + 2] - dst.data[j + 2]) <= tol) return true;
    }
    return false;
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) <= tol) continue;
    if (!near(a, b, x, y) || !near(b, a, x, y)) out[y * w + x] = 1;
  }
  return out;
}

// Connected groups of changed cells, joining cells up to `gap` apart.
function components(mask, w, h, gap) {
  const seen = new Uint8Array(w * h), out = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    const c = { x0: w, y0: h, x1: 0, y1: 0, n: 0 }, stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const k = stack.pop(), x = k % w, y = (k / w) | 0;
      c.n++; c.x0 = Math.min(c.x0, x); c.x1 = Math.max(c.x1, x); c.y0 = Math.min(c.y0, y); c.y1 = Math.max(c.y1, y);
      for (let dy = -gap; dy <= gap; dy++) for (let dx = -gap; dx <= gap; dx++) {
        const nx = x + dx, ny = y + dy, nk = ny * w + nx;
        if (nx >= 0 && ny >= 0 && nx < w && ny < h && mask[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk); }
      }
    }
    out.push(c);
  }
  return out;
}

function shrink(img, f) {
  const w = Math.ceil(img.width / f), h = Math.ceil(img.height / f), out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let dy = 0; dy < f && y * f + dy < img.height; dy++) for (let dx = 0; dx < f && x * f + dx < img.width; dx++) {
      const i = ((y * f + dy) * img.width + x * f + dx) * 4; r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++;
    }
    const o = (y * w + x) * 4; out.data[o] = r / n; out.data[o + 1] = g / n; out.data[o + 2] = b / n; out.data[o + 3] = 255;
  }
  return out;
}

function slice(img, y, h, H) {
  const out = new PNG({ width: img.width, height: H });
  out.data.fill(255);
  if (h > 0) PNG.bitblt(img, out, 0, y, img.width, h, 0, 0);
  return out;
}

function groupShots(changes, maxCrop) {
  const groups = [];
  for (const c of changes) {
    const g = groups[groups.length - 1];
    if (g && c.after.y + c.after.h - g[0].after.y <= maxCrop && c.before.y + c.before.h - g[0].before.y <= maxCrop) g.push(c);
    else groups.push([c]);
  }
  return groups;
}

function renderShot(A, B, group, { maxCrop, margin, minWidth }) {
  const w = A.width;
  let x0 = Math.max(0, Math.min(...group.map((c) => c.x)) - margin);
  let x1 = Math.min(w, Math.max(...group.map((c) => c.x + c.w)) + margin);
  if (x1 - x0 < minWidth) { const c = (x0 + x1) / 2; x1 = Math.min(w, Math.round(c + minWidth / 2)); x0 = Math.max(0, x1 - minWidth); x1 = Math.min(w, x0 + minWidth); }
  const win = (img, side) => {
    const top = Math.min(...group.map((c) => c[side].y));
    const bottom = Math.max(...group.map((c) => c[side].y + c[side].h));
    const y = Math.max(0, top - margin);
    const h = Math.min(img.height - y, maxCrop, Math.max(bottom - y + margin, 240));
    return { x: x0, y, w: x1 - x0, h };
  };
  const ca = win(A, "before"), cb = win(B, "after");
  return {
    count: group.length,
    y: group[0].after.y,
    added: group.some((c) => !c.before.h), // Production gets a dashed marker where new content goes
    removed: group.some((c) => !c.after.h), // Preview gets a dashed marker where content used to be
    desc: (() => { const d = [...new Set(group.map(describeChange))]; return d.length === 1 && group.length > 1 ? `${d[0]} (${group.length} spots)` : d.join("; "); })(),
    before: renderCrop(A, ca, group.map((c) => ({ x: c.x, y: c.before.y, w: c.w, h: c.before.h, label: !c.before.h ? "ADDED HERE" : !c.after.h ? "REMOVED" : "CHANGED" }))),
    after: renderCrop(B, cb, group.map((c) => ({ x: c.x, y: c.after.y, w: c.w, h: c.after.h, label: !c.after.h ? "REMOVED HERE" : !c.before.h ? "NEW" : "CHANGED" }))),
  };
}

export function describeChange(c) {
  const a = c.before.h, b = c.after.h;
  if (!a) return `New content added (${b}px tall)`;
  if (!b) return `Content removed (${a}px tall)`;
  if (b - a > 8) return `Changed, now ${b - a}px taller`;
  if (a - b > 8) return `Changed, now ${a - b}px shorter`;
  return "Changed in place";
}

// Turn the text diff into a short list a person can skim: what was edited, added or removed.
export function summarizeText(t, max = 8) {
  if (!t?.lines?.length) return [];
  const clean = (l) => l.slice(2).replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^[#>*\-\s]+/, "").replace(/[*_`]/g, "").trim();
  const q = (x) => `“${x.length > 100 ? x.slice(0, 99) + "…" : x}”`;
  const out = [];
  const lines = t.lines.filter((l) => clean(l));
  for (let i = 0; i < lines.length; ) {
    const del = [], add = [];
    while (i < lines.length && lines[i].startsWith("- ")) del.push(clean(lines[i++]));
    while (i < lines.length && lines[i].startsWith("+ ")) add.push(clean(lines[i++]));
    const join = (xs) => xs.map(q).join(", ");
    // Pair up small edits as "changed"; describe bigger blocks as added or removed lines.
    const pairs = del.length <= 2 ? Math.min(del.length, add.length) : 0;
    for (let k = 0; k < pairs; k++) out.push(`Changed ${q(del[k])} → ${q(add[k])}`);
    const d = del.slice(pairs), a = add.slice(pairs);
    if (d.length) out.push(`${d.length > 2 ? `Removed ${d.length} lines: ` : "Removed "}${join(d.slice(0, 3))}${d.length > 3 ? ", …" : ""}`);
    if (a.length) out.push(`${a.length > 2 ? `Added ${a.length} lines: ` : "Added "}${join(a.slice(0, 3))}${a.length > 3 ? ", …" : ""}`);
    if (!del.length && !add.length) i++;
  }
  const extra = out.length - max + (t.truncated ? 1 : 0);
  return [...out.slice(0, max), ...(extra > 0 ? [`…and more (see text changes below)`] : [])];
}

// 5x7 pixel font, just the letters the labels use, so no font files are needed.
const GLYPHS = {
  A: "01110100011000111111100011000110001", C: "01110100011000010000100001000101110", D: "11110100011000110001100011000111110",
  E: "11111100001000011110100001000011111", G: "01110100011000010111100011000101111", H: "10001100011000111111100011000110001",
  M: "10001110111010110101100011000110001", N: "10001110011010110011100011000110001", O: "01110100011000110001100011000101110",
  R: "11110100011000111110101001001010001", V: "10001100011000110001100010101000100", W: "10001100011000110101101011010101010",
  " ": "00000000000000000000000000000000000",
};

// A filled tag in the frame color with the label in white, just above the frame (or inside it at the top edge).
// The tag goes above the frame, else below it, and only inside it when neither fits.
function drawLabel(out, text, x, y0, y1, s, t) {
  const pad = 3 * s, w = text.length * 6 * s - s + 2 * pad, h = 7 * s + 2 * pad;
  const x0 = Math.max(0, Math.min(x, out.width - w));
  const ty = y0 - h >= 0 ? y0 - h : y1 + h <= out.height ? y1 : Math.min(out.height - h, Math.max(0, y0) + t);
  const put = (px, py, r, g, b) => { if (px >= 0 && py >= 0 && px < out.width && py < out.height) { const i = (py * out.width + px) * 4; out.data[i] = r; out.data[i + 1] = g; out.data[i + 2] = b; out.data[i + 3] = 255; } };
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) put(x0 + xx, ty + yy, 235, 40, 90);
  [...text].forEach((ch, n) => {
    const g = GLYPHS[ch] || GLYPHS[" "];
    for (let gy = 0; gy < 7; gy++) for (let gx = 0; gx < 5; gx++) if (g[gy * 5 + gx] === "1")
      for (let sy = 0; sy < s; sy++) for (let sx = 0; sx < s; sx++) put(x0 + pad + n * 6 * s + gx * s + sx, ty + pad + gy * s + sy, 255, 255, 255);
  });
}

function renderCrop(img, crop, boxes) {
  const out = new PNG({ width: crop.w, height: Math.max(1, crop.h) });
  if (crop.h > 0) PNG.bitblt(img, out, crop.x, crop.y, crop.w, crop.h, 0, 0);
  const t = Math.max(3, Math.round(crop.w / 400));
  const labels = [];
  const set = (x, y) => { if (x >= 0 && y >= 0 && x < out.width && y < out.height) { const i = (y * out.width + x) * 4; out.data[i] = 235; out.data[i + 1] = 40; out.data[i + 2] = 90; out.data[i + 3] = 255; } };
  for (const r of boxes) {
    // A zero-height box means rows were added or removed here: draw a marker line.
    let y0 = r.y - crop.y - (r.h ? 0 : t), y1 = r.y - crop.y + (r.h || t), x0 = r.x - crop.x, x1 = x0 + r.w;
    if (y0 <= -t && x0 <= 0 && y1 >= crop.h + t && x1 >= crop.w) continue; // whole view changed: a frame adds nothing
    // Draw the frame just outside the change so it never covers small text.
    // Where the crop has no room outside (page edges, or a change taller than the crop), fall back to the
    // inside edge so every side of the frame is still drawn.
    if (r.h) { const pad = t + 6; x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(crop.w, x1 + pad); y1 = Math.min(crop.h, y1 + pad); }
    if (!r.h) {
      // Insertion point: a dashed line with end caps, so it reads as a marker rather than part of the page.
      const mid = r.y - crop.y, cap = 4 * t;
      for (let x = x0; x < x1; x++) if ((x - x0) % 24 < 14) for (let k = -1; k <= t; k++) set(x, mid - (t >> 1) + k);
      for (const cx of [x0, x1 - 1]) for (let y = mid - cap; y <= mid + cap; y++) for (let k = 0; k < t; k++) set(cx + (cx === x0 ? k : -k), y);
      if (r.label) labels.push([r.label, x0, mid - cap, mid + cap + 1]);
      continue;
    }
    if (r.label) labels.push([r.label, x0, y0, y1]);
    for (let k = 0; k < t; k++) {
      for (let x = x0; x < x1; x++) { set(x, y0 + k); set(x, y1 - 1 - k); }
      for (let y = y0; y < y1; y++) { set(x0 + k, y); set(x1 - 1 - k, y); }
    }
  }
  const sc = Math.max(2, Math.round(crop.w / 500));
  for (const [text, x, y, yb] of labels) drawLabel(out, text, x, y, yb, sc, t);
  return PNG.sync.write(out);
}

// ---------- Text diff (line-level LCS, fine for page-sized text) ----------

export function textDiff(before, after, maxLines = 25) {
  const norm = (t) => (t || "").split("\n").map((l) => l.trim()).filter(Boolean);
  const A = norm(before), B = norm(after);
  // Too big to diff line by line: say so rather than reporting "no text changed".
  if (A.length * B.length > 4_000_000) return null;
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

// ---------- Previews ----------

// Vercel's branch alias: lowercase, anything else becomes "-".
export function vercelSlug(branch) {
  return branch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// Wait until a commit status or check (e.g. "Vercel") passes, so the preview exists before we screenshot it.
export async function waitForStatus(gh, sha, name, timeoutSec, log = console.log) {
  const deadline = Date.now() + timeoutSec * 1000;
  const want = name.toLowerCase();
  log(`Waiting for "${name}" on ${sha.slice(0, 7)}…`);
  while (true) {
    let state = null;
    try {
      const st = await gh.req("GET", `/repos/${gh.repo}/commits/${sha}/status`);
      const s = (st?.statuses || []).find((x) => x.context.toLowerCase().startsWith(want));
      if (s) state = s.state === "success" ? "success" : s.state === "pending" ? "pending" : "failure";
    } catch {}
    if (!state) {
      try {
        const cr = await gh.req("GET", `/repos/${gh.repo}/commits/${sha}/check-runs?per_page=100`);
        const c = (cr?.check_runs || []).find((x) => x.name.toLowerCase().startsWith(want));
        if (c) state = c.status !== "completed" ? "pending" : c.conclusion === "success" ? "success" : "failure";
      } catch {}
    }
    if (state === "success") return log(`"${name}" passed.`);
    if (state === "failure") throw new Error(`"${name}" failed on this commit, so there's no preview to compare.`);
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutSec}s waiting for "${name}".`);
    await new Promise((r) => setTimeout(r, Number(process.env.CVD_POLL_MS || 10000)));
  }
}

// ---------- Pages ----------

// Pages a repo serves without guessing: Next.js routes plus static .html files in public/.
export function routesFromRepoFiles(files) {
  const routes = new Set(nextRoutesFromFiles(files));
  for (const f of files) {
    const m = f.match(/^(?:public|static)\/(.+\.html?)$/);
    if (!m || /(^|\/)(404|500)\.html?$/.test(m[1])) continue;
    routes.add("/" + m[1].replace(/(^|\/)index\.html?$/, "$1"));
  }
  return [...routes];
}

// Keep only same-site page paths (no assets or API routes), "/" first, then shallow pages first.
export function normalizePages(urls, baseUrl, first = []) {
  // Map often returns www.example.com links for example.com (or the other way round): treat them as one site.
  const site = (h) => h.replace(/^www\./, "");
  const host = site(new URL(baseUrl).host);
  const out = new Set();
  for (const u of [...first, ...urls]) {
    let path;
    try { const x = new URL(u, baseUrl); if (site(x.host) !== host) continue; path = x.pathname.replace(/\/index\.html?$/i, "/"); } catch { continue; }
    if (/^\/(api|_next|_vercel)(\/|$)/.test(path) || /\.(?!html?$)[a-z0-9]{2,5}$/i.test(path)) continue;
    if (path.length > 1) path = path.replace(/\/$/, "") || "/";
    out.add(path);
  }
  first = first.map((p) => normalizePath(p, baseUrl));
  const rest = [...out].filter((p) => p !== "/" && !first.includes(p)).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  return [...new Set([...(out.has("/") ? ["/"] : []), ...first.filter((p) => out.has(p)), ...rest])];
}

// "fullPage" (default), "viewport", or a CSS selector for one element.
export function parseArea(value) {
  const v = String(value || "").trim();
  if (!v || /^full[-_ ]?page$|^full$/i.test(v)) return "fullPage";
  if (/^viewport$/i.test(v)) return "viewport";
  return { selector: v };
}
export const areaLabel = (a) => (typeof a === "object" ? a.selector : a === "viewport" ? "viewport" : "");

// "PATH AREA" lines, e.g. "/pricing #plans" or "/ viewport". Keys are normalized like page paths.
export function parseAreas(text, baseUrl) {
  const out = new Map();
  for (const line of parsePages(text)) {
    const m = line.match(/^(\S+)\s+(.+)$/);
    if (!m) throw new Error(`areas: "${line}" should be a path then an area, e.g. "/pricing #plans".`);
    out.set(normalizePath(m[1], baseUrl), parseArea(m[2]));
  }
  return out;
}

export function normalizePath(p, baseUrl) {
  let path;
  try { path = new URL(p, baseUrl).pathname; } catch { return p; }
  path = path.replace(/\/index\.html?$/i, "/");
  return path.length > 1 ? path.replace(/\/$/, "") || "/" : path;
}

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

// A page counts as changed when enough pixels changed, or when its text changed at all: a one-word copy
// edit can be far below the pixel threshold but is exactly what a reviewer wants to see.
export const commentKey = (key) => `<!-- context-visual-diff:${String(key).replace(/--/g, "")} -->`;

// Text that changed with no visible pixel change still counts (e.g. content hidden behind an intro overlay).
export const isChanged = (r, threshold) => !r.error && (r.diff.percent >= threshold || r.text?.lines?.length > 0);

export function buildReport(results, { threshold, baseUrl, previewUrl, credits, key }) {
  // Pages whose text changed first: those are almost always real edits. Pixel-only changes can be animation.
  const changed = results.filter((r) => isChanged(r, threshold)).sort((a, b) => (b.text?.lines?.length ? 1 : 0) - (a.text?.lines?.length ? 1 : 0) || b.diff.percent - a.diff.percent);
  const same = results.filter((r) => !r.error && !isChanged(r, threshold));
  const errors = results.filter((r) => r.error);
  // The key marker lets comment-mode: update find this job's own comment, not another workflow's or job's.
  const L = [MARKER, ...(key ? [commentKey(key)] : []), "## Visual changes", ""];
  if (!results.length) {
    L.push("No pages to compare. Set `pages`, or turn on `detect-pages` for a Next.js app.");
    return L.join("\n");
  }
  const ok = results.length - errors.length;
  const noun = (r) => (r.area && typeof r.area === "object" ? "element" : r.area === "viewport" ? "screen" : "page");
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  L.push(
    errors.length === results.length
      ? `⚠️ **Couldn't compare any pages.** Nothing was checked, so this is not a pass. See the errors below.`
      : changed.length
        ? `**${changed.length} of ${ok}** page${ok > 1 ? "s look" : " looks"} different on the preview compared with production.${errors.length ? ` ⚠️ ${plural(errors.length, "page")} couldn't be compared.` : ""}`
        : errors.length
          ? `No visual changes on ${plural(ok, "page")}, but ⚠️ ${plural(errors.length, "page")} couldn't be compared.`
          : `No visual changes on ${plural(ok, "page")}. ✅`,
    "",
    `<sub>${baseUrl} → ${previewUrl}</sub>`,
    ""
  );
  for (const r of changed) {
    const t = r.text;
    L.push(
      `### \`${r.path}\`${r.aliases?.length ? ` (same page as ${r.aliases.map((a) => `\`${a}\``).join(", ")})` : ""}${r.area && typeof r.area === "object" ? ` (\`${r.area.selector}\`)` : ""} · ${r.diff.percent >= 0.1 ? r.diff.percent.toFixed(1) : r.diff.percent > 0 ? "<0.1" : "0"}% of the ${noun(r)} changed${r.diff.heightChange ? ` · ${noun(r)} ${Math.abs(r.diff.heightChange)}px ${r.diff.heightChange > 0 ? "taller" : "shorter"}` : ""}`,
      "",
      ...(summarizeText(t).length ? [`**What changed${r.area && typeof r.area === "object" ? " on the page" : ""}**`, "", ...summarizeText(t).map((x) => `- ${x}`), ""] : t && !t.lines.length ? ["<sub>No text changed on this page, so this may be animation or a style change.</sub>", ""] : []),
      ...(t && !t.lines.length ? (r.diff.shots || []).slice(0, 1) : r.diff.shots || []).flatMap((sh, i, all) => [
        `**${all.length > 1 ? `Change ${i + 1} of ${all.length}: ` : ""}${sh.desc || "Changed"}** <sub>${sh.y}px down the ${noun(r)}</sub>`,
        "",
        `Production${sh.added ? " <sub>(dashed line: where the new content goes)</sub>" : ""}`,
        "",
        `<img src="${r.images?.[`before-${i}`] || ""}" width="100%">`,
        "",
        `Preview${sh.removed ? " <sub>(dashed line: where the removed content was)</sub>" : ""}`,
        "",
        `<img src="${r.images?.[`after-${i}`] || ""}" width="100%">`,
        "",
      ]),
      ...(t?.lines?.length && !r.diff.shots?.length ? ["<sub>The text changed but the screenshots look the same, so the change may be hidden (behind an overlay, below a scroll lock, or off screen).</sub>", ""] : []),
      ...(t && !t.lines.length && r.diff.shots?.length > 1 ? [`<sub>${r.diff.shots.length - 1} more spots like this. Full screenshots are in the run's artifacts.</sub>`, ""] : []),
      ...(r.diff.hiddenChanges > 0 && !(t && !t.lines.length) ? [`<sub>${r.diff.hiddenChanges} more change${r.diff.hiddenChanges === 1 ? "" : "s"} further down. Full screenshots are in the run's artifacts.</sub>`, ""] : [])
    );
    if (t && t.lines.length) {
      L.push(`<details><summary>Text changes (+${t.added} / −${t.removed} lines)</summary>`, "", "```diff", ...t.lines.map((l) => l.slice(0, 200)), ...(t.truncated ? ["…"] : []), "```", "", "</details>", "");
    }
  }
  if (same.length) L.push(`Unchanged: ${same.map((r) => [r.path, ...(r.aliases || [])].map((p) => `\`${p}\``).join(" = ")).join(", ")}`, "");
  if (errors.length) L.push(`⚠️ Couldn't compare: ${errors.map((r) => `\`${r.path}\` (${r.error})`).join("; ")}`, "");
  L.push(`<sub>Screenshots by [Context.dev](https://context.dev)${credits ? ` · ${credits} credits used` : ""}</sub>`);
  return L.join("\n");
}
