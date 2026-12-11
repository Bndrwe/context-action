import test from "node:test";
import assert from "node:assert";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { withParam, limiter, ContextDev, parseArea, parseAreas, routesFromRepoFiles, normalizePages, summarizeText, vercelSlug, waitForStatus, diffImages, textDiff, nextRoutesFromFiles, buildReport, MARKER } from "../src/lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${s.address().port}`)));

function png(w, h, ...boxes) {
  const p = new PNG({ width: w, height: h });
  p.data.fill(255);
  boxes.forEach((box, n) => { if (box) for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) { const i = (y * w + x) * 4; const c = box.c ?? n; p.data[i] = 30 + c * 60; p.data[i + 1] = 80 + ((x * 7 + (y - box.y) * 3) % 50); p.data[i + 2] = 200 - c * 40; } });
  return PNG.sync.write(p);
}
const dataUrl = (buf) => `data:image/png;base64,${buf.toString("base64")}`;

test("unit: diffImages finds moved block and size change", () => {
  const a = png(200, 100, { x: 10, y: 10, w: 40, h: 40 });
  assert.strictEqual(diffImages(a, a).percent, 0);
  const b = png(200, 120, { x: 100, y: 10, w: 40, h: 40 });
  const d = diffImages(a, b);
  assert.ok(d.percent > 5, String(d.percent));
  assert.strictEqual(d.heightChange, 20);
  assert.ok(d.changes.length >= 1);
  assert.ok(d.shots[0].before.length > 0 && d.shots[0].after.length > 0);
});

test("unit: content pushed down by an insertion isn't a change; separate edits are separate changes", () => {
  const before = png(400, 1600, { x: 20, y: 50, w: 200, h: 60, c: 0 }, { x: 20, y: 700, w: 300, h: 80, c: 1 }, { x: 20, y: 1400, w: 100, h: 40, c: 2 });
  // Insert a 120px banner at y=300, and change the last block's size.
  const after = png(400, 1720, { x: 20, y: 50, w: 200, h: 60, c: 0 }, { x: 40, y: 300, w: 250, h: 120, c: 3 }, { x: 20, y: 820, w: 300, h: 80, c: 1 }, { x: 20, y: 1520, w: 180, h: 40, c: 2 });
  const d = diffImages(before, after);
  assert.strictEqual(d.changes.length, 2, JSON.stringify(d.changes));
  assert.ok(d.changes[0].after.y >= 290 && d.changes[0].after.y <= 300, JSON.stringify(d.changes[0]));
  assert.ok(d.changes[1].after.y >= 1510, JSON.stringify(d.changes[1]));
  assert.strictEqual(d.shots.length, 2);
  assert.ok(d.percent < 15, String(d.percent));
});

test("unit: Vercel branch slug and waiting for the preview", async () => {
  assert.strictEqual(vercelSlug("claude/Project_thread-baqbkz"), "claude-project-thread-baqbkz");
  let calls = 0;
  const gh = { repo: "acme/site", req: async (m, u) => { calls++; return u.endsWith("/status") ? { statuses: [{ context: "Vercel", state: calls < 3 ? "pending" : "success" }] } : {}; } };
  process.env.CVD_POLL_MS = "1";
  await waitForStatus(gh, "abc1234", "Vercel", 5, () => {});
  assert.strictEqual(calls, 3);
  const bad = { repo: "acme/site", req: async () => ({ statuses: [{ context: "Vercel – portfolio", state: "failure" }] }) };
  await assert.rejects(waitForStatus(bad, "abc1234", "vercel", 5, () => {}), /failed/);
});

test("unit: plain-English summary of text changes", () => {
  const t = textDiff("# Pricing\nStarter $10\nPro $20\nOld footer", "# Pricing\nStarter $12\nPro $20\n[Team plan](/team)");
  assert.deepStrictEqual(summarizeText(t), ["Changed “Starter $10” → “Starter $12”", "Changed “Old footer” → “Team plan”"]);
  const big = textDiff("A\nB", "A\nNew 1\nNew 2\nNew 3\nNew 4\nB");
  assert.deepStrictEqual(summarizeText(big), ["Added 4 lines: “New 1”, “New 2”, “New 3”, …"]);
});

test("unit: finds every page from repo files and the site map", () => {
  assert.deepStrictEqual(routesFromRepoFiles(["app/page.tsx", "app/about/page.tsx", "public/draft-warehouse.html", "public/work/heytea/index.html", "public/404.html", "public/x.png"]).sort(), ["/", "/about", "/draft-warehouse.html", "/work/heytea/"]);
  assert.deepStrictEqual(
    normalizePages(["/", "https://acme.com/blog/post", "https://acme.com/about/", "https://other.com/x", "/logo.png", "/api/hi", "/pricing", "/work/heytea/"], "https://acme.com", ["/pricing"]),
    ["/", "/pricing", "/about", "/blog/post", "/work/heytea"]
  );
});

test("unit: a run where every page failed doesn't look green", () => {
  const all = buildReport([{ path: "/", error: "Context.dev 401" }], { threshold: 0.5, baseUrl: "https://a.com", previewUrl: "https://b.com" });
  assert.match(all, /Couldn't compare any pages/);
  assert.doesNotMatch(all, /✅/);
  const some = buildReport([{ path: "/", error: "boom" }, { path: "/a", diff: { percent: 0 } }], { threshold: 0.5, baseUrl: "https://a.com", previewUrl: "https://b.com" });
  assert.match(some, /No visual changes on 1 page, but ⚠️ 1 page couldn't be compared/);
});

test("unit: textDiff", () => {
  const t = textDiff("# Pricing\nStarter $10\nPro $20", "# Pricing\nStarter $12\nPro $20\nTeam $50");
  assert.deepStrictEqual([...t.lines].sort(), ["+ Starter $12", "+ Team $50", "- Starter $10"]);
  assert.strictEqual(t.added, 2);
  assert.strictEqual(t.removed, 1);
});

test("unit: Next.js route detection", () => {
  assert.deepStrictEqual(
    nextRoutesFromFiles(["app/page.tsx", "app/(marketing)/pricing/page.tsx", "src/app/blog/[slug]/page.tsx", "app/docs/layout.tsx", "pages/about.tsx", "pages/index.js", "pages/api/x.ts", "pages/_app.tsx", "README.md"]).sort(),
    ["/", "/about", "/pricing"]
  );
});

test("unit: empty report", () => {
  assert.match(buildReport([], { threshold: 0.5 }), /No pages to compare/);
});

test("e2e: Vercel deployment_status run compares prod vs preview, stores images on a branch, comments", async () => {
  const shots = {
    "https://acme.com/": png(300, 200, { x: 10, y: 10, w: 50, h: 50 }),
    "https://pr-7.acme.dev/": png(300, 200, { x: 10, y: 10, w: 50, h: 50 }),
    "https://acme.com/pricing": png(300, 200, { x: 10, y: 10, w: 50, h: 50 }),
    "https://pr-7.acme.dev/pricing": png(300, 260, { x: 150, y: 10, w: 80, h: 80 }),
  };
  const md = { "https://acme.com/pricing": "# Pricing\nStarter $10", "https://pr-7.acme.dev/pricing": "# Pricing\nStarter $12\nTeam plan" };
  const ctxCalls = [];
  const ctx = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const body = JSON.parse(b);
      ctxCalls.push({ auth: req.headers.authorization, body });
      if (body.url.endsWith("/broken")) { res.writeHead(200); return res.end(JSON.stringify({ screenshot: { requested: true, success: false, error_code: "WEBSITE_NOT_FOUND" } })); }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ url: body.url, screenshot: { requested: true, success: true, data: dataUrl(shots[body.url]) }, markdown: { requested: true, success: true, data: md[body.url] || "# Home" }, key_metadata: { credits_consumed: 1 } }));
    });
  });
  const gh = { blobs: 0, trees: [], commits: [], refs: [], comments: [] };
  const github = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const body = b ? JSON.parse(b) : null;
      const send = (o, code = 200) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      const u = req.url.split("?")[0];
      if (u === "/repos/acme/site/commits/abc123/pulls") return send([{ number: 7 }]);
      if (u === "/repos/acme/site/pulls/7/files") return send([{ filename: "app/(marketing)/pricing/page.tsx", status: "modified" }, { filename: "README.md", status: "modified" }]);
      if (u === "/repos/acme/site/git/ref/heads/visual-diff-assets") return send({ message: "Not Found" }, 404);
      if (u === "/repos/acme/site/git/blobs") { gh.blobs++; return send({ sha: `blob${gh.blobs}` }); }
      if (u === "/repos/acme/site/git/trees") { gh.trees.push(body); return send({ sha: "tree1" }); }
      if (u === "/repos/acme/site/git/commits") { gh.commits.push(body); return send({ sha: "commit1" }); }
      if (u === "/repos/acme/site/git/refs") { gh.refs.push(body); return send({}); }
      if (u === "/repos/acme/site/issues/7/comments" && req.method === "GET") return send(gh.comments);
      if (u === "/repos/acme/site/issues/7/comments" && req.method === "POST") { gh.comments.push({ id: 1, body: body.body }); return send({}); }
      send({ message: "unexpected " + req.method + " " + u }, 500);
    });
  });
  const [ctxUrl, ghUrl] = await Promise.all([listen(ctx), listen(github)]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cvd-"));
  fs.writeFileSync(path.join(dir, "event.json"), JSON.stringify({ deployment_status: { state: "success", environment_url: "https://pr-7.acme.dev/" }, deployment: { sha: "abc123", environment: "Preview – site" } }));
  try {
    const r = await new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(here, "..", "src", "main.mjs")], {
        env: {
          PATH: process.env.PATH, CONTEXT_DEV_API_URL: ctxUrl, GITHUB_API_URL: ghUrl, GITHUB_REPOSITORY: "acme/site", GITHUB_EVENT_PATH: path.join(dir, "event.json"),
          GITHUB_RUN_ID: "99", GITHUB_OUTPUT: path.join(dir, "out"), GITHUB_STEP_SUMMARY: path.join(dir, "summary"), CVD_OUT_DIR: path.join(dir, "shots"),
          "INPUT_CONTEXT-API-KEY": "ctx_test", "INPUT_BASE-URL": "https://acme.com",
          INPUT_PAGES: "/\n/broken", "INPUT_DETECT-PAGES": "true", "INPUT_GITHUB-TOKEN": "gh", "INPUT_VERCEL-BYPASS-SECRET": "s3cret",
        },
      });
      let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("close", (code) => resolve({ code, out }));
    });
    assert.strictEqual(r.code, 0, r.out);
    // 3 pages (/, /broken, detected /pricing) x 2 captures
    assert.strictEqual(ctxCalls.length, 6);
    assert.ok(ctxCalls.every((c) => c.auth === "Bearer ctx_test"));
    const prevCall = ctxCalls.find((c) => c.body.url === "https://pr-7.acme.dev/pricing");
    assert.deepStrictEqual(prevCall.body.sharedParams.headers, { "x-vercel-protection-bypass": "s3cret", "x-vercel-set-bypass-cookie": "true" });
    assert.strictEqual(ctxCalls.find((c) => c.body.url === "https://acme.com/pricing").body.sharedParams.headers, undefined, "bypass header only goes to the preview");
    assert.strictEqual(prevCall.body.screenshotParams.area, "fullPage");
    assert.strictEqual(prevCall.body.maxAgeMs, 0);

    // Only /pricing changed -> 3 images in one orphan commit
    assert.ok(gh.blobs >= 2);
    assert.deepStrictEqual(gh.commits[0].parents, []);
    assert.strictEqual(gh.refs[0].ref, "refs/heads/visual-diff-assets");
    assert.deepStrictEqual(gh.trees[0].tree.map((t) => t.path), ["pr-7/99-1/pricing-1-before.png", "pr-7/99-1/pricing-1-after.png"]);

    const c = gh.comments[0].body;
    assert.ok(c.startsWith(MARKER));
    assert.match(c, /\*\*1 of 2\*\* pages look different on the preview compared with production\. ⚠️ 1 page couldn't be compared/);
    assert.match(c, /### `\/pricing` · \d+\.\d% of the page changed · page 60px taller/);
    assert.match(c, /\*\*What changed\*\*\n\n- Changed “Starter \$10” → “Starter \$12”\n- Added “Team plan”/);
    assert.match(c, /<img src="https:\/\/github\.com\/acme\/site\/raw\/commit1\/pr-7\/99-1\/pricing-1-after\.png"/);
    assert.match(c, /Text changes \(\+2 \/ −1 lines\)/);
    assert.match(c, /\+ Team plan/);
    assert.match(c, /Unchanged: `\/`/);
    assert.match(c, /Couldn't compare: `\/broken` \(production: screenshot failed: WEBSITE_NOT_FOUND\)/);
    assert.match(c, /4 credits used/);
    assert.ok(fs.existsSync(path.join(dir, "shots", "pricing-after-full.png")));
    assert.match(fs.readFileSync(path.join(dir, "out"), "utf8"), /changed-count<<__CVD_EOF__\n1\n/);
    fs.writeFileSync(path.join(here, "..", "sample-comment.md"), c);
  } finally {
    ctx.close(); github.close();
  }
});

test("unit: screenshot areas (full page, viewport, element)", () => {
  assert.strictEqual(parseArea(""), "fullPage");
  assert.strictEqual(parseArea("full-page"), "fullPage");
  assert.strictEqual(parseArea("Viewport"), "viewport");
  assert.deepStrictEqual(parseArea("section:nth-child(2) > .plans"), { selector: "section:nth-child(2) > .plans" });
  const m = parseAreas("/pricing/ #plans\n# a comment\nhttps://acme.com/ viewport", "https://acme.com");
  assert.deepStrictEqual([...m], [["/pricing", { selector: "#plans" }], ["/", "viewport"]]);
  assert.throws(() => parseAreas("/pricing", "https://acme.com"), /path then an area/);
});

test("unit: www and bare domain links count as the same site; listed paths are normalized", () => {
  assert.deepStrictEqual(normalizePages(["https://www.acme.com/about", "https://acme.com/blog"], "https://acme.com", ["/pricing/"]), ["/pricing", "/about", "/blog"]);
  assert.deepStrictEqual(normalizePages(["/work/heytea/index.html", "/work/heytea", "/index.html"], "https://acme.com"), ["/", "/work/heytea"]);
});

test("unit: textDiff on huge pages is skipped, not reported as 'no text changed'", () => {
  const big = Array.from({ length: 2500 }, (_, i) => `line ${i}`).join("\n");
  assert.strictEqual(textDiff(big, big + "\nmore"), null);
  const r = buildReport([{ path: "/", text: null, diff: { percent: 5, heightChange: 0, shots: [], hiddenChanges: 0 } }], { threshold: 0.5, baseUrl: "https://a.com", previewUrl: "https://b.com" });
  assert.doesNotMatch(r, /No text changed/);
  assert.match(r, /\*\*1 of 1\*\* page looks different/);
});

test("unit: Context.dev retries a server error once and explains failures", async () => {
  let n = 0;
  const ok = { screenshot: { success: true, data: "data:image/png;base64," + png(10, 10).toString("base64") } };
  const fetchImpl = async () => (++n === 1 ? new Response("{}", { status: 502 }) : new Response(JSON.stringify(ok), { status: 200 }));
  const c = new ContextDev({ apiKey: "k", fetchImpl, retryMs: 1 });
  await c.capture("https://a.com", { area: { selector: "#x" } });
  assert.strictEqual(n, 2);
  const bad = new ContextDev({ apiKey: "k", retryMs: 1, fetchImpl: async () => new Response(JSON.stringify({ screenshot: { success: false, error_code: "INPUT_VALIDATION_ERROR", message: "screenshotParams.area.selector matched 0 elements" } }), { status: 200 }) });
  await assert.rejects(bad.capture("https://a.com", { area: { selector: "#x" } }), /INPUT_VALIDATION_ERROR: screenshotParams\.area\.selector matched 0 elements/);
});

test("e2e: area, areas and screenshot options reach Context.dev; pending deployments are skipped", async () => {
  const calls = [];
  const ctx = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const body = JSON.parse(b); calls.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ screenshot: { success: true, data: dataUrl(png(100, 100)) }, markdown: { success: true, data: "# Same" } }));
    });
  });
  const ctxUrl = await listen(ctx);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cvd-"));
  const run = (event, extra = {}) => {
    fs.writeFileSync(path.join(dir, "event.json"), JSON.stringify(event));
    return new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(here, "..", "src", "main.mjs")], {
        env: {
          PATH: process.env.PATH, CONTEXT_DEV_API_URL: ctxUrl, GITHUB_API_URL: "http://127.0.0.1:9", GITHUB_REPOSITORY: "acme/site", GITHUB_EVENT_PATH: path.join(dir, "event.json"),
          GITHUB_STEP_SUMMARY: path.join(dir, "summary"),
          "INPUT_CONTEXT-API-KEY": "ctx_test", "INPUT_BASE-URL": "https://acme.com", "INPUT_PREVIEW-URL": "https://pr.acme.dev", INPUT_COMMENT: "false", "INPUT_GITHUB-TOKEN": "gh", ...extra,
        },
      });
      let out = ""; p.stdout.on("data", (d) => (out += d)); p.on("close", (code) => resolve({ code, out }));
    });
  };
  try {
    let r = await run({ deployment_status: { state: "pending" }, deployment: { sha: "abc" } }, { INPUT_PAGES: "/" });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /Deployment is pending/);
    assert.strictEqual(calls.length, 0);

    r = await run({}, { INPUT_PAGES: "/\n/about", INPUT_AREA: "main", INPUT_AREAS: "/pricing/ #plans\n/about viewport", INPUT_VIEWPORT: "390x844", INPUT_THEME: "dark", INPUT_WAIT: "#ready", "INPUT_SCREENSHOT-PARAM": "visual-diff" });
    assert.strictEqual(r.code, 0, r.out);
    const area = (u) => calls.find((c) => c.url.split("?")[0] === u).screenshotParams.area;
    assert.deepStrictEqual(area("https://acme.com/"), { selector: "main" });
    assert.strictEqual(area("https://pr.acme.dev/about"), "viewport");
    assert.deepStrictEqual(area("https://pr.acme.dev/pricing"), { selector: "#plans" }, "pages named in areas are compared");
    assert.strictEqual(calls.length, 6);
    assert.deepStrictEqual(calls[0].sharedParams.viewport, { width: 390, height: 844 });
    assert.strictEqual(calls[0].sharedParams.theme, "dark");
    assert.strictEqual(calls[0].sharedParams.waitFor, "#ready");
    assert.ok(calls.every((c) => new URL(c.url).searchParams.get("visual-diff") === "1"), "screenshot-param goes to both sites");

    // Two paths serving the same page are reported once.
    r = await run({}, { INPUT_PAGES: "/\n/index-copy", "INPUT_GITHUB-TOKEN": "gh" });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(fs.readFileSync(path.join(dir, "summary"), "utf8"), /Unchanged: `\/` = `\/index-copy`\n/);

    r = await run({}, { INPUT_PAGES: "/", INPUT_THEME: "purple" });
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /theme must be light or dark/);
  } finally {
    ctx.close();
  }
});

test("unit: a small copy edit counts as a change even under the pixel threshold", () => {
  const r = { path: "/essay", text: textDiff("Writing\nBody", "Essay\nBody"), diff: { percent: 0.02, heightChange: 0, shots: [], hiddenChanges: 0 } };
  const rep = buildReport([r], { threshold: 0.5, baseUrl: "https://a.com", previewUrl: "https://b.com" });
  assert.match(rep, /\*\*1 of 1\*\* page looks different/);
  assert.match(rep, /Changed “Writing” → “Essay”/);
  const still = buildReport([{ ...r, text: textDiff("A", "A") }], { threshold: 0.5, baseUrl: "https://a.com", previewUrl: "https://b.com" });
  assert.match(still, /No visual changes/);
  const hidden = buildReport([{ ...r, diff: { percent: 0, heightChange: 0, shots: [], hiddenChanges: 0 } }], { threshold: 0.5, baseUrl: "https://a.com", previewUrl: "https://b.com" });
  assert.match(hidden, /0% of the page changed/);
  assert.match(hidden, /may be hidden/);
});

test("e2e: comment-mode update edits only this job's comment; 429s back off and retry", async () => {
  let ctxN = 0;
  const ctx = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      if (++ctxN <= 2) { res.writeHead(429, { "Retry-After": "0" }); return res.end("{}"); }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ screenshot: { success: true, data: dataUrl(png(50, 50)) }, markdown: { success: true, data: "# Same" } }));
    });
  });
  const edits = [], posts = [];
  const existing = [
    { id: 1, body: `${MARKER}\n<!-- context-visual-diff:Visual diff/other-job -->\nold other` },
    { id: 2, body: `${MARKER}\n<!-- context-visual-diff:Visual diff/mine -->\nold mine` },
  ];
  const github = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const send = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.method === "GET" && req.url.startsWith("/repos/acme/site/issues/3/comments")) return send(existing);
      if (req.method === "PATCH") { edits.push(req.url); return send({}); }
      if (req.method === "POST") { posts.push(req.url); return send({}); }
      send({});
    });
  });
  const [ctxUrl, ghUrl] = await Promise.all([listen(ctx), listen(github)]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cvd-"));
  fs.writeFileSync(path.join(dir, "event.json"), "{}");
  try {
    const r = await new Promise((resolve) => {
      const p = spawn(process.execPath, [path.join(here, "..", "src", "main.mjs")], {
        env: {
          PATH: process.env.PATH, CONTEXT_DEV_API_URL: ctxUrl, GITHUB_API_URL: ghUrl, GITHUB_REPOSITORY: "acme/site", GITHUB_EVENT_PATH: path.join(dir, "event.json"),
          GITHUB_WORKFLOW: "Visual diff", GITHUB_JOB: "mine", CVD_RETRY_MS: "1",
          "INPUT_CONTEXT-API-KEY": "k", "INPUT_BASE-URL": "https://acme.com", "INPUT_PREVIEW-URL": "https://pr.acme.dev", INPUT_PAGES: "/", "INPUT_PR-NUMBER": "3", "INPUT_COMMENT-MODE": "update", "INPUT_GITHUB-TOKEN": "gh",
        },
      });
      let out = ""; p.stdout.on("data", (d) => (out += d)); p.on("close", (code) => resolve({ code, out }));
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /\/: 0\.00% changed/);
    assert.deepStrictEqual(edits, ["/repos/acme/site/issues/comments/2"]);
    assert.deepStrictEqual(posts, []);
  } finally {
    ctx.close(); github.close();
  }
});

test("unit: limiter keeps Context.dev requests to max-concurrent", async () => {
  for (const n of [1, 2]) {
    let active = 0, peak = 0;
    const ok = JSON.stringify({ screenshot: { success: true, data: "data:image/png;base64," + png(10, 10).toString("base64") } });
    const fetchImpl = async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 15)); active--; return new Response(ok); };
    const limit = limiter(n);
    const a = new ContextDev({ apiKey: "k", fetchImpl, limit }), b = new ContextDev({ apiKey: "k", fetchImpl, limit });
    await Promise.all([1, 2, 3].flatMap((i) => [a.capture(`https://a.com/${i}`), b.capture(`https://b.com/${i}`)]));
    assert.strictEqual(peak, n);
  }
});

test("unit: change frames clear small text and keep all four sides at page edges", () => {
  const red = (buf) => { const p = PNG.sync.read(buf); return (x, y) => { const i = (y * p.width + x) * 4; return p.data[i] === 235 && p.data[i + 1] === 40 && p.data[i + 2] === 90; }; };
  // A small change in the middle: the frame sits outside it, so the changed pixels stay visible.
  const small = diffImages(png(1200, 600, { x: 500, y: 300, w: 40, h: 12, c: 0 }), png(1200, 600, { x: 500, y: 300, w: 40, h: 12, c: 3 }));
  // Every pixel of the changed block (color c=3 → r=210, b=80) must still be visible in the crop.
  const sp = PNG.sync.read(small.shots[0].after);
  let visible = 0; for (let i = 0; i < sp.data.length; i += 4) if (sp.data[i] === 210 && sp.data[i + 2] === 80) visible++;
  assert.strictEqual(visible, 40 * 12, "frame covers the changed text");
  // A full-width change at the very top: left, right and top sides are all drawn.
  const full = diffImages(png(800, 400, { x: 0, y: 0, w: 800, h: 60, c: 0 }), png(800, 400, { x: 0, y: 0, w: 800, h: 60, c: 3 }, { x: 10, y: 200, w: 50, h: 50, c: 1 }), { minWidth: 800 });
  const f = red(full.shots[0].after), fp = PNG.sync.read(full.shots[0].after);
  assert.ok(f(0, 30), "left side missing"); assert.ok(f(fp.width - 1, 30), "right side missing"); assert.ok(f(400, 0), "top side missing");
});

test("screenshot-param keeps existing query and accepts NAME=VALUE", () => {
  assert.strictEqual(withParam("https://a.com/x?y=2", "visual-diff"), "https://a.com/x?y=2&visual-diff=1");
  assert.strictEqual(withParam("https://a.com/", "mode=shot"), "https://a.com/?mode=shot");
  assert.strictEqual(withParam("https://a.com/", undefined), "https://a.com/");
});
