# Context.dev Visual Diff

A GitHub Action that shows reviewers what a pull request does to every page of your site. It screenshots production and the PR's preview with [Context.dev](https://context.dev), then comments on the PR with a plain-English list of what changed and a boxed before/after crop of each change.

Reviewers see the change without opening the preview, and copy edits (prices, headings, legal text) are spelled out.

## What it posts

> ### `/pricing` · 4.2% of the page changed · page 60px taller
>
> **What changed**
> - Changed “Starter $10” → “Starter $12”
> - Added “Team plan”
>
> **Change 1 of 2: Changed, now 60px taller** <sub>412px down the page</sub>
>
> Production / Preview: both cropped to the change, with the change boxed
>
> Unchanged: `/`, `/about`

Content that only moved down because something above it grew isn't counted as a change. Each run posts a fresh comment at the bottom of the PR (set `comment-mode: update` to keep one comment and edit it instead), and a run where pages couldn't be captured says so instead of showing a pass.

## Setup (Vercel, about 2 minutes)

1. Get a free [Context.dev](https://context.dev) API key (no card) and add it as a repo secret named `CONTEXT_DEV_API_KEY`.
2. If your Vercel previews ask you to log in (the default), open your Vercel project → **Settings → Deployment Protection → Protection Bypass for Automation**, click **Add** (leave the box empty so Vercel generates it), and save the secret as a repo secret named `VERCEL_AUTOMATION_BYPASS_SECRET`.
3. Add `.github/workflows/visual-diff.yml`. Change `base-url`, and `myapp` / `myteam` in `preview-url` to match one of your preview links (Vercel's bot comment on any PR shows it):

```yaml
name: Visual diff
on:
  pull_request:
  workflow_dispatch:
    inputs:
      pr: { description: "PR number to re-check", required: true }
concurrency: { group: "visual-diff-${{ github.event.pull_request.number || inputs.pr }}", cancel-in-progress: true }
permissions:
  contents: write        # screenshots go on a visual-diff-assets branch
  pull-requests: write
  statuses: read         # to wait for Vercel to finish the preview
  checks: read
jobs:
  diff:
    runs-on: ubuntu-latest
    steps:
      - uses: Bndrwe/context-action@main
        with:
          context-api-key: ${{ secrets.CONTEXT_DEV_API_KEY }}
          vercel-bypass-secret: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
          base-url: https://myapp.com
          preview-url: https://myapp-git-{branch}-myteam.vercel.app
          wait-for: Vercel
          pr-number: ${{ inputs.pr }}
```

On every PR it waits for Vercel to finish the preview, finds every page (routes in your repo, static `.html` files, and the live site's links via Context.dev Map), screenshots both sites, and comments with a list of what changed and a boxed before/after crop of each change.

To re-check a PR, run the workflow from the Actions tab with its number.

### Full page, one screen, or one element

By default each page is captured full length. Context.dev can also capture just the [viewport or a single element](https://docs.context.dev/scrape/screenshot), which is handy for a pricing table, a nav bar, or a page with a fixed or 3D background (full-page captures repeat it):

```yaml
          area: fullPage          # or viewport, or a CSS selector such as main
          areas: |                # per-page overrides: PATH AREA
            /pricing #plans
            /3d-demo viewport
          viewport: 390x844       # mobile
          theme: dark
          wait: "#app-loaded"     # milliseconds, or a selector to wait for
```

An element selector must match exactly one visible element on both sites, or that page is reported as not compared with Context.dev's reason.

### Clocks, timers and other things that change on every load

A live clock, a countdown, a random quote or an animated background looks different in every capture. Set `screenshot-param` and the action adds it to every URL it captures, on both sites:

```yaml
          screenshot-param: visual-diff   # captures /pricing?visual-diff=1
```

Then have the page hold still when it sees it:

```js
const FREEZE = new URLSearchParams(location.search).has("visual-diff");
clock.textContent = FREEZE ? "12:00:00 pm" : now();
```

The capture browser looks like normal Chrome, so the page can't tell on its own that it's being captured.

### Other setups

- **Netlify or other hosts that post GitHub deployments:** use `on: deployment_status` and leave out `preview-url`; the action reads the deployment URL and finds the PR itself.
- **Any other preview:** set `preview-url` directly (it can use `{branch}`, `{pr}` and `{sha}`). For other auth, `preview-headers` takes JSON headers and sends them to the preview only.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `context-api-key` | required | Context.dev API key |
| `base-url` | required | The "before" site, usually production |
| `preview-url` | deployment URL | The "after" site. Supports `{branch}`, `{pr}`, `{sha}`. Automatic on `deployment_status` events |
| `wait-for` | empty | Commit status or check to wait for first, e.g. `Vercel` |
| `wait-timeout` | `900` | Seconds to wait |
| `pages` | `auto` | Paths to compare, one per line. `auto` finds every page; mix it with extra paths |
| `area` | `fullPage` | What to capture: `fullPage`, `viewport`, or a CSS selector for one element |
| `areas` | empty | Per-page overrides, one `PATH AREA` per line, e.g. `/pricing #plans` |
| `viewport-pages` | empty | Pages to capture as one screen (same as `PATH viewport` in `areas`) |
| `detect-pages` | `false` | With an explicit `pages` list, also check pages whose files changed in the PR (on by default with `auto`) |
| `threshold` | `0.5` | Percent of the page that must change to count |
| `max-pages` | `10` | Cap per run; each page costs two captures |
| `max-concurrent` | `2` | Most Context.dev requests at once. `1` captures strictly one at a time |
| `viewport` | `1440x900` | Capture viewport, e.g. `390x844` for mobile |
| `theme` | browser default | `light` or `dark` |
| `screenshot-param` | empty | Query parameter added to every captured URL, e.g. `visual-diff`, so the site can stop clocks and animation |
| `wait` | `500` | Milliseconds to wait before capturing (Context.dev also waits for CSS animations to settle), or a CSS selector to wait for |
| `vercel-bypass-secret` | empty | Vercel Protection Bypass for Automation secret |
| `preview-headers` | empty | JSON headers for the preview only, e.g. a Vercel protection bypass |
| `assets-branch` | `visual-diff-assets` | Where screenshots are stored |
| `fail-on-change` | `false` | Fail the job when anything changed |
| `comment` | `true` | Post the PR comment |
| `comment-mode` | `new` | `new` posts a fresh comment each run; `update` edits one comment in place |

Outputs: `changed-count`, `report`.

## Notes

- Captures are always fresh (`maxAgeMs: 0`), full page unless you set `area`, with cookie banners and popups dismissed.
- Each page costs two captures, plus one Map call per run when `pages` is `auto`. The free plan's 1,000 credits cover about 50 runs of 10 pages.
- Both URLs must be reachable from the internet. If the preview shows a Vercel login page, the action says so and explains the fix instead of posting a useless diff.
- The free plan allows 2 requests at once, so by default the action never has more than 2 in flight. If several workflows or jobs share one key, set `max-concurrent: 1` and chain the jobs with `needs:` so they run in sequence. Rate limits are retried with backoff, and timeouts or server errors are retried once.

## Tests

```bash
npm install && npm test
```
