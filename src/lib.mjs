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

export function diffImages(beforeBuf, afterBuf) {
  const a = PNG.sync.read(beforeBuf);
  const b = PNG.sync.read(afterBuf);
  const w = Math.max(a.width, b.width);
  const h = Math.max(a.height, b.height);
  const diff = new PNG({ width: w, height: h });
  const changed = pixelmatch(pad(a, w, h).data, pad(b, w, h).data, diff.data, w, h, { threshold: 0.1, includeAA: false, alpha: 0.2 });
  return { percent: (changed / (w * h)) * 100, changedPixels: changed, png: PNG.sync.write(diff), heightChange: b.height - a.height };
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
      "| Production | Preview | Diff |",
      "|---|---|---|",
      `| <img src="${r.images.before}" width="260"> | <img src="${r.images.after}" width="260"> | <img src="${r.images.diff}" width="260"> |`,
      ""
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
