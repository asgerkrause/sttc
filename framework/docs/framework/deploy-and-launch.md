# Deploy and launch

Build output is static files in `dist/`. Never edit `dist/`; rebuild from source.

## Build contract

Use Bun:

```bash
bun install
bun run build
```

Deploy settings:

| Setting | Value |
| --- | --- |
| Build command | `bun run build` |
| Output directory | `dist` |
| Dev command | `bun run dev` |
| Install command | `bun install` |
| Runtime | Bun `>= 1.4.4` |

`bun run build` runs `check` at the end and fails on a renderer contract violation. `bun run doctor` typechecks and runs the same checks out of band.

The check reads the elements of each built page. It does not read links in comments, code samples, or `data-*` attributes.

- A root-relative `href` on `<a>`, `<area>`, or `<link>` must lead to a file or a route in `dist/`. Only `<a>` and `<area>` may also point to a checked permanent redirect. Its query and fragment are ignored. Relative links and absolute URLs are not checked.
- A path under `/assets/images/`, `/assets/videos/`, or `/assets/files/` must exist when an attribute, script, style, or JSON file refers to it. An absolute or protocol-relative URL counts only on the host in `site.url`.

Automation can use `bun run build --json` or `bun run check --json`. These commands emit one versioned result; require both zero exit status and a valid success envelope. For handoff, unset `SNZ_DEV` and run `bun run check --json --launch` from the exact source revision being delivered. `check --skip-build --json` inspects existing output and cannot confirm freshness. Run typechecking separately. See [JSON command output](./cli-output.md) for warnings, profiles, failures, and compatibility rules.

Framework changes are verified with `bun run framework:verify` and the separate [browser behavior gate](./browser-testing.md). The create smoke also checks a [customized historical consumer](./consumer-upgrades.md). These development checks do not certify deployed headers or content accuracy.

## Package resolution

`@byak/sttc` is published to npm. `bunx @byak/sttc create <dir>` creates a site that depends on `^<version>` from npm. A site created from this repository's checkout depends on `"@byak/sttc": "file:<path to the checkout>"`, so `bun install` links the renderer from disk and the site follows that checkout. A site created from a packed tarball (`bun pm pack`, then `STTC_CREATE_MODE=packaged`) depends on `^<version>` from npm, which installs anywhere, including Vercel. Publishing requires explicit human approval and is not part of any build or verify script.

## Dev and preview

`bun run dev` builds on change, serves `dist/` on `http://127.0.0.1:3000`, and reloads the tab over server-sent events. A failed build swaps the tab to a build-error page that reloads back to the site when the next build passes. `bun run preview` serves `dist/` on `http://127.0.0.1:4173` without HMR, gzips text, JavaScript, JSON, and SVG responses when the client accepts gzip, and sets `Cache-Control`; it is the Lighthouse target. Its cache policy is a local approximation, not the Vercel rules below: every `/assets/*` response gets `public, max-age=31536000, immutable`, HTML gets `public, max-age=0, must-revalidate`, and everything else gets `public, max-age=3600`. A replaced image under `/assets/images/` can therefore stay stale in the browser between preview runs; reload with the cache disabled or open a fresh profile. Dev sends `Cache-Control: no-store` on HTML responses with the reload script and serves uncompressed content. Both servers bind `127.0.0.1` unless `HOST` is set, refuse paths that resolve above `dist/` (`/..%2Fpackage.json` is 404), and serve the site's 404 page with status 404 for unknown and malformed paths. A missing file under `/assets/` gets a plain-text 404. `PORT` overrides the port.

Dev starts its watchers before building and announces the URL after the first build. Saves during a build trigger another pass. A watcher failure at startup exits with the affected path. Later failures log once per path while dev retries and checks for changes. If a file event goes missing, dev normally finds the edit on its next scan. Scans start about a second apart on small sites and run less often on large trees to limit idle CPU use. Fix the path or system watch limit to restore immediate feedback.

Keep editor scratch folders outside watched source directories. Files in hidden folders can still be imported by `src/app.ts` or published from `src/files/`.

For shared pages, content and modules, link directly to the source directory. Dev tracks the project’s links and the source folders it scans. Dev can miss a move that starts and ends during one build if it affects an intermediate link or a parent folder outside the project. Save a source edit or restart `bun run dev` to rebuild.

Keep `src/images/` and configured PagesCMS media directories inside the project, even through links. Dev rechecks their targets after a folder is moved or replaced. If a link points outside the project, fix the link and save. Dev picks up the repair without a restart.

## Permanent redirects

Add `"redirects": "vercel.json"` to `src/site.json` to check and serve the entire redirect array in the project’s existing `vercel.json`. Merge these fields into that file and keep its other settings.

```json
{
  "trailingSlash": true,
  "redirects": [
    { "source": "/old/", "destination": "/docs/", "permanent": true },
    { "source": "/da/gammel/", "destination": "/da/docs/start/", "statusCode": 301 }
  ]
}
```

- Use exactly three fields. Choose `permanent: true` for 308 or a numeric `statusCode` of 301 or 308.
- Both paths are case-sensitive and end in a slash. Each segment contains only ASCII letters, digits, hyphens or underscores. Omit conditions, patterns, queries, fragments and origins.
- Each source must be unique and clear of served pages, index aliases, `/`, `/404/`, `/assets/`, `/lib/`, `/routes/` and `/__snz/`.
- Point directly to a listed production page, including `/`, content or generated pages. Drafts, unlisted pages, 404s, redirect chains and loops fail even with `--allow-broken-links`. Declare each language path explicitly.

Build writes only `source`, `destination` and numeric `status` to `dist/redirects.json`. This reserves that output path. Dev uses full checked builds for opted-in projects. Dev and preview accept either spelling of an incoming path with or without its final slash and preserve the query string. Run `bun run check --skip-build` to compare the published table with the current configuration and emitted pages. Rebuild after edits.

Static files alone cannot issue HTTP redirects. Deploy the authored rules with Vercel or configure another host to serve the moves using the published table. Verify slash handling and other host rules separately. To keep custom host rules outside STTC, omit the site setting and rebuild.

## Vercel

Project includes Vercel config:

```json
{
  "framework": null,
  "installCommand": "bun install",
  "buildCommand": "bun run build",
  "devCommand": "bun run dev",
  "outputDirectory": "dist",
  "bunVersion": "1.x",
  "cleanUrls": true,
  "trailingSlash": true
}
```

Header defaults:

- `/assets/*` gets `public, max-age=0, must-revalidate`;
- hashed assets under `/assets/css/` and `/assets/js/` (`*.[hash].css|js|woff|woff2`) get `public, max-age=31536000, immutable`; the hashed rule sits after the general rule because Vercel applies later matching rules over earlier ones for the same header key;
- discovery files such as `llms.txt`, `robots.txt`, and `sitemap.xml` get `public, max-age=3600`.

Immutable applies only to hashed paths, so a replaced image or video is picked up on the next revalidation. `bun run check` applies a source-pattern heuristic to `vercel.json`: it warns when an immutable rule's `source` does not contain a hash group such as `\.([a-f0-9]{8,})\.`. It does not evaluate what a custom rule matches, so a rule that contains the hash group as an optional part still passes the check while matching unhashed files. The project remains responsible for confirming that any custom immutable rule matches hashed assets only.

Static sites remain static by default. No Vercel Functions or Middleware are enabled by framework defaults. A hard load of `/does-not-exist/` serves `dist/404.html` with status 404.

## Analytics

The runtime injects no analytics script. `snz.track()` dispatches `snz:track`; subscribe in `src/app.ts` and forward to the provider the project chose. See [Runtime](./runtime.md#snztrack-and-analytics) for the PostHog and Vercel recipes.

## Environment variables

Only `PUBLIC_*` variables are inlined into browser code.

Do not expose secrets through `PUBLIC_*`. Keep private provider keys in hosting integration settings or server-side systems outside the static site.

## Launch checks

`bun run build`, `bun run check`, and `bun run doctor` are the normal verification. `bun run doctor -- --launch` is the production gate.

Launch mode fails on:

- `site.url` that is not a public HTTPS origin, or whose host is `localhost`, a `.localhost` or `.local` name, a loopback, private, or link-local address, or `example.com`;
- a missing `image`, a missing or unreadable `src/images/og.png`, or an OG master smaller than 600×315 (the starter ships a 1×1 placeholder);
- `site.name`, `site.description`, or the home page `<SEO title>` still equal to the starter's values;
- a retained `dist/__build-error.html` or an unchanged `...` or `TODO` scaffold meta description,
- a duplicate page title, a missing route H1, a missing image `alt`, a link with no accessible name (text, an image `alt`, `aria-label`, or `title`), a URL in output on a private or local host, or a draft leaking into production.

Launch mode warns on:

- repeated HTML IDs, including a section whose ID matches a generated heading slug. The warning identifies both lines in the built page. Set distinct IDs in source.
- more than two render-blocking head stylesheets, a head `<script src>` without `type="module"`, `defer`, or `async`, and `@import` left in emitted CSS. These are project choices, so they never fail a build;
- a duplicate or weak description, vague link text, a public post without an author, a `product.path` with no matching canonical page, and a local author URL with no matching output. Confirm intended redirects separately.

Every `check` warns when `vercel.json` drifts from the values above.

TTF or OTF fonts under `src/styles/` fail every build; commit WOFF or WOFF2 and point `@font-face` at those files.

Measure Lighthouse against `bun run preview` or the deployed origin, not `bun run dev`. A passing command is evidence, not visual or editorial approval. Review content accuracy, keyboard flow, assistive technology, responsive presentation, consent, external services, and deployment ownership separately. Fix source files, not generated output.

## Static handoff

If handing off files instead of deploying from git, provide:

- source repo
- Bun version requirement
- build command: `bun run build`
- output directory: `dist`
- required `PUBLIC_*` env vars, if any
- hosting notes for forms, analytics, and third-party scripts

## S3/R2-compatible hosting

Dedicated S3 deploy adapter is deferred. Current path: build locally or in CI, then upload `dist/` with hosting-specific tooling.

Cache policy should match framework intent:

- long immutable cache for hashed assets only
- short cache or normal revalidation for HTML, media, and discovery files

Never print or commit deploy credentials.
