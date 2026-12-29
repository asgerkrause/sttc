# Audit route delivery budgets

From an installed site, run `bunx --no-install sttc audit --performance`.
The audit runs a fresh checked build, replacing `dist/` and updating the usual build caches.
It reads project source and runs the same trusted loaders as a build.
It rejects symlinks in source, content, output, build state, image cache and audit inputs.
Run it without concurrent edits or builds. It does not write source, fetch remote assets or upload reports.

## Compare two builds

Save a successful report at the project root before changing the site.

```sh
bunx --no-install sttc audit --performance --json > before.json
```

Add an optional `performance.json` beside `package.json`. Omit any section you don't need.
Leave out `baseline` to enforce limits without comparing builds.

```json
{
  "baseline": "before.json",
  "defaults": { "html": 50000, "cssGzip": 16000, "jsGzip": 20000, "media": 900000 },
  "routes": { "/work/example/": { "media": 1500000 } }
}
```

After the edit, run the audit again. Redirect to a different file if saving this report.
Shell redirection truncates the destination before STTC reads it.

- Limits are inclusive, nonnegative safe integers in bytes. Use `html`, `css`, `js`, `media`, `htmlGzip`, `cssGzip` or `jsGzip`.
- Use exact built paths including the trailing slash. Defaults cover every route, including unlisted pages and `/404/`. Each override replaces only the named metrics.
- Use a project-root baseline filename ending in `.json` with letters, digits, dots, underscores or hyphens. The audit checks the successful v1 envelope, unique routes and files, and recomputes totals from the listed sizes. It cannot verify the provenance or completeness of a hand-edited inventory.
- Missing evidence, unknown settings, empty rules, duplicate keys, unmatched paths and exceeded limits fail the audit. Build and check ignore this file.

## Read the result

With `--json`, require exit zero and a [version 1 success](./cli-output.md) for `audit`.
`performance.bunVersion` records the compressor version. Baselines must use the same Bun version because gzip sizes can differ.
Each entry in `performance.routes` gives the route `path`, summed `bytes`, contributing `files` and `unknown` origins or unresolved reference types.
A budget failure exits 1 and retains the measurements. A failed build returns diagnostics without stale measurements.

With a baseline, `performance.comparison` lists `added` and `removed` paths and one entry in `deltas` per common route.
Each metric is current minus baseline bytes. Positive numbers show increases. Changes alone do not fail the audit.

## What counts

Each decoded local path counts once per route, ignoring query and fragment. File paths start at the output root. A directory URL with or without a trailing slash counts the same `index.html` file.
HTML includes inline code and data URLs. External stylesheets and scripts contribute separate raw bytes and individual Bun gzip sizes.
Media uses raw bytes and includes fonts, icons, posters, CSS URLs, SVG image and use references, object, embed and frame documents.
Inline SVG contributes `url()` references in masks, filters, clip paths, fills, strokes, `marker-start`, `marker-mid`, `marker-end` and cursors.
The `marker` shorthand counts in CSS only. HTML inside `foreignObject` can contain another inline SVG with its own presentation attributes.
Colors and document fragments such as `url(#mask)` add no files. Legacy HTML `background` URLs count on the body, tables, columns (`col`), column groups (`colgroup`), row groups, rows and cells.
The audit follows static HTML references, preloads, prefetch hints, responsive candidates and CSS imports, including same-origin absolute URLs.
Missing route HTML or files under `/assets/` fail the audit. Other absent same-origin paths appear as `host path` in `unknown`, since the host can serve them.
The standard scroll bootstrap adds the emitted Lenis script and stylesheet to the inventory even when reduced motion can skip both.

- `shared` means at least two routes reference the file. Each pays its full size.
- `deferred` means every observed reference uses lazy loading, script defer or module semantics. Picture sources inherit the fallback image’s loading mode. The conditional Lenis files count as deferred. Preloads and prefetch hints count as eager for this bound.
- `responsive` marks a candidate in `srcset`, `imagesrcset`, `image-set()` or `-webkit-image-set()`. The sum includes all candidates, fallbacks and conditional CSS resources, a conservative upper bound for selection among those files.

This inventory measures local files. Network transfer, cache hits, browser selection and LCP remain unknown.
An inline `<script type="speculationrules">` adds `speculative navigation: speculationrules` to `unknown`.
The browser can prefetch or prerender another page immediately or after interaction, as with the starter’s moderate prefetch.
The audit counts the rules in HTML and leaves speculative destinations out of that route’s totals.
It flags the script even if no request occurs. Rules supplied by response headers or injected at runtime are invisible to the scanner.
The scanner does not execute JavaScript, traverse module imports, inspect embedded documents or model every CSS escape and image function.
The route’s `unknown` list flags scripts with possible module dependencies and embedded documents whose own dependencies remain unmeasured, including inline `srcdoc` and embedded data URLs. These flags are conservative, including dynamic import syntax in comments or strings.
External origins are listed without fetching their paths. Use browser traces for actual requests and timing.
