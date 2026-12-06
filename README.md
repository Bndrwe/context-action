# Context.dev Visual Diff

A GitHub Action that shows reviewers what a pull request does to your site. For each page, it captures production and the PR's preview with [Context.dev](https://context.dev), then posts before and after crops of the part that changed, with the changes boxed, in one PR comment, plus a text diff of what the page says.

Reviewers see the visual change without opening the preview, and copy changes (prices, headings, legal text) show up as a readable diff.

## What it posts

> ### `/pricing` · 11.4% of pixels changed · page +60px taller
>
> **Production** / **Preview**: both cropped to the part of the page that changed, with each changed area boxed

>
> Text changes (+2 / −1 lines)
> ```diff
> - Starter $10
> + Starter $12
> + Team plan
> ```
>
> Unchanged: `/`, `/docs`

The comment is updated in place on each run.

## Setup (Vercel, about 2 minutes)

1. Get a free [Context.dev](https://context.dev) API key (no card) and add it as a repo secret named `CONTEXT_DEV_API_KEY`.
2. If your Vercel previews ask you to log in (the default), open your Vercel project → **Settings → Deployment Protection → Protection Bypass for Automation**, click **Add**, and save the secret as a repo secret named `VERCEL_AUTOMATION_BYPASS_SECRET`.
3. Add `.github/workflows/visual-diff.yml`, changing only `base-url`:

```yaml
name: Visual diff
on: deployment_status
permissions:
  contents: write        # screenshots go on a visual-diff-assets branch
  pull-requests: write
jobs:
  diff:
    runs-on: ubuntu-latest
    steps:
      - uses: Bndrwe/context-action@main
        with:
          context-api-key: ${{ secrets.CONTEXT_DEV_API_KEY }}
          vercel-bypass-secret: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}
          base-url: https://your-site.com
          pages: |
            /
```

When Vercel finishes a preview, the action picks up its URL and its PR on its own and comments there. Production and failed deploys are skipped. Netlify and other hosts that post GitHub deployments work the same way (leave out the Vercel secret).

Workflows triggered by `deployment_status` only run from the default branch, so merge the workflow before testing it on a PR.

### Other setups

On a plain `pull_request` workflow, pass `preview-url` yourself. For other auth, `preview-headers` takes JSON headers and sends them to the preview only.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `context-api-key` | required | Context.dev API key |
| `base-url` | required | The "before" site, usually production |
| `preview-url` | deployment URL | The "after" site. Automatic on `deployment_status` events |
| `pages` | `/` | Paths to compare, one per line |
| `detect-pages` | `false` | Add routes for Next.js page files changed in the PR (dynamic routes are skipped) |
| `threshold` | `0.5` | Percent of pixels that must change to count |
| `max-pages` | `10` | Cap per run; each page costs two captures |
| `viewport` | `1440x900` | Capture viewport |
| `vercel-bypass-secret` | empty | Vercel Protection Bypass for Automation secret |
| `preview-headers` | empty | JSON headers for the preview only, e.g. a Vercel protection bypass |
| `assets-branch` | `visual-diff-assets` | Where screenshots are stored |
| `fail-on-change` | `false` | Fail the job when anything changed |
| `comment` | `true` | Post or update the PR comment |

Outputs: `changed-count`, `report`.

## Notes

- Captures are always fresh (`maxAgeMs: 0`), full page, with cookie banners and popups dismissed.
- Both URLs must be reachable from the internet. If the preview shows a Vercel login page, the action says so and explains the fix instead of posting a useless diff.
- Pages are compared one at a time so the free plan's concurrency limit isn't hit. Rate limits are retried.

## Tests

```bash
npm install && npm test
```

<!-- demo run -->
