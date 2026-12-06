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

## Setup

1. Get a free Context.dev API key (no card, 1,000 credits a month) and add it as a repo secret named `CONTEXT_DEV_API_KEY`.
2. Add a workflow. For Vercel, copy [`examples/vercel.yml`](examples/vercel.yml). The minimum is:

```yaml
- uses: Bndrwe/context-action@v1
  with:
    context-api-key: ${{ secrets.CONTEXT_DEV_API_KEY }}
    base-url: https://acme.com
    preview-url: https://acme-git-${{ github.head_ref }}-team.vercel.app
    pages: |
      /
      /pricing
```

The job needs `contents: write` (screenshots are committed to a `visual-diff-assets` branch so the comment can show them) and `pull-requests: write`.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `context-api-key` | required | Context.dev API key |
| `base-url` | required | The "before" site, usually production |
| `preview-url` | required | The "after" site, usually the preview deploy |
| `pages` | `/` | Paths to compare, one per line |
| `detect-pages` | `false` | Add routes for Next.js page files changed in the PR (dynamic routes are skipped) |
| `threshold` | `0.5` | Percent of pixels that must change to count |
| `max-pages` | `10` | Cap per run; each page costs two captures |
| `viewport` | `1440x900` | Capture viewport |
| `preview-headers` | empty | JSON headers for the preview only, e.g. a Vercel protection bypass |
| `assets-branch` | `visual-diff-assets` | Where screenshots are stored |
| `fail-on-change` | `false` | Fail the job when anything changed |
| `comment` | `true` | Post or update the PR comment |

Outputs: `changed-count`, `report`.

## Notes

- Captures are always fresh (`maxAgeMs: 0`), full page, with cookie banners and popups dismissed.
- Both URLs must be reachable from the internet. For protected Vercel previews, pass the bypass header in `preview-headers`.
- Pages are compared one at a time so the free plan's concurrency limit isn't hit. Rate limits are retried.

## Tests

```bash
npm install && npm test
```

<!-- demo run -->
