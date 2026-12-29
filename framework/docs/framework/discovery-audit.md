# Discovery audit

Call `auditDiscovery(context.distDir, result.routes, site)` immediately after a successful full production `build({ context })`. Pass the same project’s loaded site configuration and the complete build result. The function reads regular output files only. It returns an ordered array of errors with `severity`, public `route`, output `file`, `message` and repair `hint`. Site-wide findings use `/`. There is no CLI flag.

The checked build already verifies route identities, alternate links, dates, alias agreement and sitemap and manifest consistency. The audit uses each HTML head and the configured origin to check social tags, connected JSON-LD, route JSON and public membership. It skips 404 and noindex pages. Featured pages belong above Optional in `llms.txt`. Other public pages still belong in both indexes.

The audit converts each built `main` to Markdown and compares both copies and the corresponding section of `llms-full.txt` in manifest order. It reports the first mismatched section because later boundaries may have moved. Findings omit excerpts and parser errors.

## Limits

- The [Markdown rules](./seo-aeo-geo.md#discovery-files-the-build-emits) omit hidden responses, closed dialogs and `data-snz-no-markdown`. CSS and scripts can change visibility. The audit runs neither and fetches no URLs. HTML, metadata and explicit schemas remain public.
- The writer and audit share extraction and schema helpers. They can agree on the same mistake. Matching output cannot establish author intent, detect coordinated edits to every copy or predict search rankings.
- The audit checks image agreement across social tags. A page may override the site image. It checks index links, placement and configured notes without interpreting free-form site facts. It assumes an unchanged output tree during the read.
