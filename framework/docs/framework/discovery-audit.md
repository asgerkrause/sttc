# Discovery audit

Call `auditDiscovery(context.distDir, result.routes, site)` immediately after a successful full production `build({ context })`. Pass the same project’s loaded site configuration and the complete build result. The function reads regular output files only. It returns an ordered array of errors with `severity`, public `route`, output `file`, `message` and repair `hint`. Site-wide findings use `/`. There is no CLI flag.

The checked build already verifies route identities, alternate links, modified dates, alias agreement and sitemap and manifest consistency. The audit uses each HTML head and the configured origin to check social tags, connected JSON-LD, route JSON and public membership. It compares article publication and modification tags with the declared BlogPosting dates. It checks that 404 and noindex routes stay out of public discovery. Featured pages belong above Optional in `llms.txt`. Other public pages still belong in both indexes.

The audit converts each built `main` to Markdown and compares both copies and the corresponding section of `llms-full.txt` in manifest order. It reports the first mismatched section because later boundaries may have moved. Findings omit excerpts and parser errors.

## Limits

- The [Markdown rules](./seo-aeo-geo.md#discovery-files-the-build-emits) omit hidden responses, closed dialogs and `data-snz-no-markdown`. CSS and scripts can change visibility. The audit runs neither and fetches no URLs. HTML, metadata and explicit schemas remain public.
- The writer and audit share extraction and schema helpers. They can agree on the same mistake. Matching output cannot establish author intent, detect coordinated edits to every copy or predict search rankings.
- The first Open Graph image must agree with the Twitter image. Additional Open Graph images and page overrides are allowed. The audit checks configured site facts and featured placement. It does not reconstruct component usage, verify unrelated custom JSON-LD or inspect files outside the known route paths. It assumes an unchanged tree during the read.
- Feeds are outside this audit. `feed.json` publishes source Markdown in `content_text`. Text hidden by a component can still appear there even when both Markdown copies and `llms-full.txt` omit it. A future feed audit needs the public post inventory and source content to check membership and text in `feed.json` and `feed.xml`. Rendered page text alone cannot establish what the feeds should contain.
