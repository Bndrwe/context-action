import fs from "node:fs";
import { createHash } from "node:crypto";
import { ContextDev, limiter, isChanged, diffImages, textDiff, parsePages, parseArea, parseAreas, normalizePath, nextRoutesFromFiles, routesFromRepoFiles, normalizePages, joinUrl, slug, buildReport, commentKey, MARKER, vercelSlug, waitForStatus } from "./lib.mjs";

const input = (n, d = "") => {
  const v = process.env[`INPUT_${n.toUpperCase()}`];
  return v === undefined || v.trim() === "" ? d : v.trim();
};
const setOutput = (n, v) => process.env.GITHUB_OUTPUT && fs.appendFileSync(process.env.GITHUB_OUTPUT, `${n}<<__CVD_EOF__\n${v}\n__CVD_EOF__\n`);
const log = (...a) => console.log(...a);

class GitHub {
  constructor(token, repo, api = "https://api.github.com") { Object.assign(this, { token, repo, api: api.replace(/\/$/, "") }); }
  async req(method, path, body) {
    const res = await fetch(`${this.api}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "context-visual-diff", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404 && method === "GET") return null;
    if (!res.ok) throw new Error(`GitHub ${method} ${path.split("?")[0]} → ${res.status}`);
    return res.status === 204 ? null : res.json();
  }
  async changedFiles(number) {
    const out = [];
    for (let page = 1; page <= 30; page++) {
      const b = await this.req("GET", `/repos/${this.repo}/pulls/${number}/files?per_page=100&page=${page}`);
      out.push(...b.filter((f) => f.status !== "removed").map((f) => f.filename));
      if (b.length < 100) break;
    }
    return out;
  }
  // Commit all images to a side branch in one commit and return their URLs.
  async uploadImages(branch, files) {
    const tree = [];
    for (const f of files) {
      const blob = await this.req("POST", `/repos/${this.repo}/git/blobs`, { content: f.buffer.toString("base64"), encoding: "base64" });
      tree.push({ path: f.path, mode: "100644", type: "blob", sha: blob.sha });
    }
    // Several runs (parallel jobs, quick pushes) can update the branch at once. If our ref update loses the
    // race, rebuild the commit on the new tip and try again.
    for (let attempt = 0; ; attempt++) {
      const ref = await this.req("GET", `/repos/${this.repo}/git/ref/heads/${branch}`);
      const parent = ref?.object?.sha || null;
      const baseTree = parent ? (await this.req("GET", `/repos/${this.repo}/git/commits/${parent}`)).tree.sha : undefined;
      const t = await this.req("POST", `/repos/${this.repo}/git/trees`, { tree, ...(baseTree ? { base_tree: baseTree } : {}) });
      const c = await this.req("POST", `/repos/${this.repo}/git/commits`, { message: "Visual diff screenshots [skip ci]", tree: t.sha, parents: parent ? [parent] : [] });
      try {
        if (parent) await this.req("PATCH", `/repos/${this.repo}/git/refs/heads/${branch}`, { sha: c.sha });
        else await this.req("POST", `/repos/${this.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: c.sha });
      } catch (e) {
        if (attempt < 4 && /→ (409|422)/.test(e.message)) { await new Promise((r) => setTimeout(r, 500 + Math.random() * 1500)); continue; }
        throw e;
      }
      return Object.fromEntries(files.map((f) => [f.path, `https://github.com/${this.repo}/raw/${c.sha}/${f.path}`]));
    }
  }
  async upsertComment(number, body, mode = "new", key = MARKER) {
    if (mode === "new") return this.req("POST", `/repos/${this.repo}/issues/${number}/comments`, { body });
    for (let page = 1; page <= 10; page++) {
      const list = await this.req("GET", `/repos/${this.repo}/issues/${number}/comments?per_page=100&page=${page}`);
      const mine = list.find((c) => c.body?.includes(key));
      if (mine) return this.req("PATCH", `/repos/${this.repo}/issues/comments/${mine.id}`, { body });
      if (list.length < 100) break;
    }
    return this.req("POST", `/repos/${this.repo}/issues/${number}/comments`, { body });
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

async function main() {
  const event = process.env.GITHUB_EVENT_PATH ? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) : {};
  const ds = event.deployment_status;
  // On deployment_status, only finished preview deployments are worth capturing, even with preview-url set.
  if (ds) {
    if (ds.state !== "success") return log(`Deployment is ${ds.state}; nothing to compare yet.`);
    if (/prod/i.test(event.deployment?.environment || "") || event.deployment?.production_environment) return log("Production deployment; skipping.");
  }
  const repo = process.env.GITHUB_REPOSITORY;
  const gh = new GitHub(input("github-token"), repo, process.env.GITHUB_API_URL);
  let pr = event.pull_request || null;
  let prNumber = pr?.number || Number(input("pr-number", "0")) || null;
  if (!prNumber && event.deployment?.sha) {
    try { prNumber = (await gh.req("GET", `/repos/${repo}/commits/${event.deployment.sha}/pulls`))?.[0]?.number || null; } catch (e) { log(`Couldn't find the PR for ${event.deployment.sha} (${e.message}).`); }
  }
  if (!pr && prNumber) { try { pr = await gh.req("GET", `/repos/${repo}/pulls/${prNumber}`); } catch (e) { log(`Couldn't read PR #${prNumber} (${e.message}).`); } }
  const sha = pr?.head?.sha || event.deployment?.sha || "";
  const branch = pr?.head?.ref || event.deployment?.ref || "";

  const baseUrl = input("base-url");
  let previewUrl = input("preview-url") || ds?.environment_url || ds?.target_url || "";
  if (!baseUrl) throw new Error("base-url is required.");
  if (!previewUrl) throw new Error("preview-url is required (it's only automatic on deployment_status events).");
  if (/\{(branch|pr|sha)\}/.test(previewUrl)) {
    if (previewUrl.includes("{branch}") && !branch) throw new Error("preview-url uses {branch}, but this run has no PR branch. Run it on pull_request, or pass pr-number.");
    previewUrl = previewUrl.replaceAll("{branch}", vercelSlug(branch)).replaceAll("{pr}", String(prNumber || "")).replaceAll("{sha}", sha.slice(0, 7));
    log(`Preview: ${previewUrl}`);
    const host = new URL(previewUrl).hostname.split(".")[0];
    if (host.length > 63) log(`::warning::${host} is longer than 63 characters, so Vercel shortens it and this URL may not exist. Use a shorter branch name or set preview-url directly.`);
  }
  const waitFor = input("wait-for");
  if (waitFor && !sha) log(`::warning::wait-for is set, but this run has no commit to check, so it isn't waiting for "${waitFor}".`);
  if (waitFor && sha) await waitForStatus(gh, sha, waitFor, Number(input("wait-timeout", "900")), log);

  const apiKey = input("context-api-key");
  console.log(`::add-mask::${apiKey}`);
  const num = (name, d) => { const v = Number(input(name, String(d))); if (!Number.isFinite(v) || v < 0) throw new Error(`${name} must be a number.`); return v; };
  const threshold = num("threshold", 0.5);
  const maxPages = num("max-pages", 10);
  const [vw, vh] = input("viewport", "1440x900").toLowerCase().split("x").map(Number);
  const wait = input("wait", "500");
  const theme = input("theme").toLowerCase();
  if (theme && !["light", "dark"].includes(theme)) throw new Error("theme must be light or dark.");
  let headers = {};
  if (input("preview-headers")) {
    try { headers = JSON.parse(input("preview-headers")); } catch { throw new Error("preview-headers must be a JSON object."); }
  }
  const bypass = input("vercel-bypass-secret");
  if (bypass) { console.log(`::add-mask::${bypass}`); headers = { "x-vercel-protection-bypass": bypass, "x-vercel-set-bypass-cookie": "true", ...headers }; }


  const maxConcurrent = num("max-concurrent", 2);
  if (maxConcurrent < 1 || !Number.isInteger(maxConcurrent)) throw new Error("max-concurrent must be a whole number, 1 or more.");
  const opts = { limit: limiter(maxConcurrent), apiKey, baseUrl: process.env.CONTEXT_DEV_API_URL || undefined, viewport: { width: vw || 1440, height: vh || 900 }, waitFor: /^\d+$/.test(wait) ? Number(wait) : wait, theme: theme || undefined, ignore: input("ignore").split("\n").map((l) => l.trim()).filter(Boolean), retryMs: Number(process.env.CVD_RETRY_MS || 5000) };
  const prod = new ContextDev(opts);
  const prev = new ContextDev({ ...opts, headers });
  // What to capture on each page: the area input for all pages, viewport-pages and areas per page.
  const defaultArea = parseArea(input("area", "fullPage"));
  const areas = parseAreas(input("areas"), baseUrl);
  for (const p of parsePages(input("viewport-pages"))) if (!areas.has(normalizePath(p, baseUrl))) areas.set(normalizePath(p, baseUrl), "viewport");
  const areaFor = (p) => areas.get(p) ?? defaultArea;
  const listed = parsePages(input("pages", "auto"));
  // Pages named in areas or viewport-pages are compared too, ahead of auto-found ones.
  let pages = [...new Set([...listed.filter((p) => p !== "auto"), ...areas.keys()])];
  let changedRoutes = [];
  if ((input("detect-pages", "false") === "true" || listed.includes("auto")) && prNumber) {
    try { changedRoutes = routesFromRepoFiles(await gh.changedFiles(prNumber)); } catch (e) { log(`Couldn't list changed files (${e.message}).`); }
    log(`Pages changed in this PR: ${changedRoutes.join(", ") || "none"}`);
  }
  let found = [];
  if (listed.includes("auto")) {
    if (sha) {
      try { found.push(...routesFromRepoFiles((await gh.req("GET", `/repos/${repo}/git/trees/${sha}?recursive=1`)).tree.filter((t) => t.type === "blob").map((t) => t.path))); } catch (e) { log(`Couldn't read the repo's files (${e.message}).`); }
    }
    found.push("/");
    try { found.push(...(await prod.mapUrls(new URL(baseUrl).hostname))); } catch (e) { log(`Couldn't map ${baseUrl} (${e.message}).`); }
  }
  pages = normalizePages([...pages, ...found], baseUrl, [...pages, ...changedRoutes]);
  log(`Pages to compare: ${pages.join(", ")}`);
  if (pages.length > maxPages) { log(`::warning::Comparing the first ${maxPages} of ${pages.length} pages (max-pages).`); pages = pages.slice(0, maxPages); }


  let credits = 0;
  const results = await pool(pages, 1, async (p) => {
    try {
      const area = areaFor(p);
      // A wait selector that never appears makes Context.dev give up on the page with a generic error.
      const waitHint = typeof opts.waitFor === "string" ? ` (is there an element matching the wait selector "${opts.waitFor}" on this page?)` : "";
      const side = (name) => (e) => { e.message = `${name}: ${e.message}${waitHint && /WEBSITE_ACCESS_ERROR|408|TIMEOUT/i.test(e.message) ? waitHint : ""}`; throw e; };
      const [a, b] = await Promise.all([prod.capture(joinUrl(baseUrl, p), { area }).catch(side("production")), prev.capture(joinUrl(previewUrl, p), { area }).catch(side("preview"))]);
      credits += (a.credits || 0) + (b.credits || 0);
      if (/Log in to Vercel|vercel\.com\/sso-api|Authentication Required/i.test(b.markdown || "") && !/Log in to Vercel/i.test(a.markdown || "")) {
        throw new Error("the preview shows a Vercel login page. In Vercel go to Settings → Deployment Protection → Protection Bypass for Automation, save it as a repo secret, and set vercel-bypass-secret: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}");
      }
      const diff = diffImages(a.png, b.png);
      log(`${p}: ${diff.percent.toFixed(2)}% changed`);
      return { path: p, area, before: a, after: b, diff, text: a.markdown != null && b.markdown != null ? textDiff(a.markdown, b.markdown) : null };
    } catch (e) {
      log(`${p}: ${e.message}`);
      return { path: p, area: areaFor(p), error: e.message };
    }
  });

  // Rewrites can serve one page at two paths (e.g. / and /index.html). When both captures match byte for
  // byte, report it once and list the other path with it.
  const byId = new Map();
  for (const r of [...results]) {
    if (r.error) continue;
    const id = createHash("sha1").update(r.before.png).update(r.after.png).digest("hex");
    const first = byId.get(id);
    if (first) { (first.aliases ||= []).push(r.path); results.splice(results.indexOf(r), 1); } else byId.set(id, r);
  }
  const changed = results.filter((r) => isChanged(r, threshold));
  if (changed.length) {
    const runDir = `pr-${prNumber || "manual"}/${process.env.GITHUB_RUN_ID || Date.now()}-${process.env.GITHUB_RUN_ATTEMPT || 1}`;
    const files = changed.flatMap((r) => r.diff.shots.flatMap((sh, i) => ["before", "after"].map((k) => ({ key: `${k}-${i}`, r, path: `${runDir}/${slug(r.path)}-${i + 1}-${k}.png`, buffer: sh[k] }))));
    try {
      const urls = await gh.uploadImages(input("assets-branch", "visual-diff-assets"), files);
      for (const f of files) (f.r.images ||= {})[f.key] = urls[f.path];
    } catch (e) {
      log(`::warning::Couldn't store screenshots in the repo (${e.message}). Needs contents: write. Images are in the run artifacts instead.`);
      for (const f of files) (f.r.images ||= {})[f.key] = "";
    }
    if (process.env.CVD_OUT_DIR) {
      fs.mkdirSync(process.env.CVD_OUT_DIR, { recursive: true });
      for (const f of files) fs.writeFileSync(`${process.env.CVD_OUT_DIR}/${f.path.split("/").pop()}`, f.buffer);
      for (const r of changed) for (const k of ["before", "after"]) fs.writeFileSync(`${process.env.CVD_OUT_DIR}/${slug(r.path)}-${k}-full.png`, r[k].png);
    }
  }

  const key = `${process.env.GITHUB_WORKFLOW || ""}/${process.env.GITHUB_JOB || ""}`;
  const report = buildReport(results, { threshold, baseUrl, previewUrl, credits, key });
  const failed = results.filter((r) => r.error);
  if (failed.length && failed.length < results.length) log(`::warning::Couldn't compare ${failed.map((r) => r.path).join(", ")}.`);
  setOutput("changed-count", changed.length);
  setOutput("report", report);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n");
  if (input("comment", "true") === "true" && prNumber) {
    try { await gh.upsertComment(prNumber, report, input("comment-mode", "new"), commentKey(key)); } catch (e) { log(`::warning::Couldn't post the PR comment (${e.message}).`); }
  }
  if (input("fail-on-change", "false") === "true" && changed.length) {
    console.log(`::error::${changed.length} page(s) changed visually.`);
    process.exitCode = 1;
  }
  if (results.length && results.every((r) => r.error)) {
    console.log(`::error::No page could be compared. First error: ${results[0].error}`);
    process.exitCode = 1;
  }
}

main().catch((e) => { console.log(`::error::${e.message}`); process.exitCode = 1; });
