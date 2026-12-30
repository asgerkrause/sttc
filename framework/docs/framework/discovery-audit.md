# Discovery audit

Run `sttc audit --discovery` in a trusted project. Add `--json` for the [version 1 report](./cli-output.md#discovery-audit). Choose exactly one audit mode. Discovery ignores `performance.json` and clears `SNZ_DEV` in its worker.

Discovery refuses symlinks and multiply linked files under `src/`, `content/`, `dist/`, `.snz/` and `node_modules/.cache/sttc/` before building. A refusal leaves the previous publication unchanged. After publication the audit reads only regular files with one link.

Stop other writers first. STTC checks project paths, runs a fresh checked production build and publishes `dist/` **before** comparing files under the build lock. A finding exits 1 and leaves that publication in place. The build can update `.snz/` and the image cache. Collection loaders run as trusted code with their usual side effects, including any image planning passes. The comparison never reruns them. Suppressing worker output does not sandbox loaders or Bun preloads.

Fix the source and rerun the same command. Editing `dist/` cannot repair the next build. If the build fails, discard previous evidence. After a path refusal or interruption, [inspect paths before rebuilding](./cli-output.md#recover-after-a-refusal-or-interruption). For detailed build diagnostics, run `sttc check` locally once paths are safe. Its output can contain private values. Run typechecking, launch checks and browser tests separately.

## What the comparison covers

The checked build already verifies route identities, alternate links, modified dates, alias agreement and sitemap and manifest consistency. The audit uses each HTML head and the configured origin to check social tags, connected JSON-LD, route JSON and public membership. It compares article publication and modification tags with the declared BlogPosting dates. It checks that 404 and noindex routes stay out of public discovery. Featured pages belong above Optional in `llms.txt`. Other public pages still belong in both indexes.

The audit compares each route’s `main` with both Markdown copies and the corresponding section of `llms-full.txt` in manifest order. It expects an empty route body in all three places when `main` or an ancestor excludes it from Markdown. The audit reports the first mismatched section because later boundaries may have moved. It counts complete route listings in `llms.txt`, so a title or description can quote another listing. Findings omit excerpts and parser errors.

The audit compares regular `feed.xml` and `feed.json` files byte for byte with RSS and JSON Feed generated from the same build’s site configuration and final public posts, newest first. Even whitespace changes count. Drafts and unlisted posts stay out. With no public posts, both files must be absent. A route may own a directory with either name.

JSON Feed uses normalized source Markdown for ordinary posts, even when a template or shell hides the body. Posts containing components use the resolved body after template and shell exclusions. A hidden shell can therefore produce empty route Markdown and still publish ordinary source in the feed. Keep private information out of source intended for publication.

## Limits

- The [Markdown rules](./seo-aeo-geo.md#discovery-files-the-build-emits) omit hidden responses, closed dialogs and `data-snz-no-markdown`. CSS and scripts can change visibility. The audit runs neither and fetches no URLs. HTML, metadata and explicit schemas remain public.
- If the shell has several `main` elements, the audit uses the renderer’s line breaks and differences between routes to identify the one it filled. Identical layouts and route text can leave this ambiguous. The audit then prefers the first `main` eligible for Markdown.
- When SEO replaces an existing shell block, the renderer leaves the end of the route head unmarked. The audit compares trailing markup across all documents, including the 404. Identical route templates can look like shell markup. Where line breaks allow either reading, the audit uses the order of links and schemas in the manifest and route JSON to distinguish them. Coordinated changes to that shared markup and the inventory can go undetected.
- The writer and audit share extraction, schema and feed serialization helpers. They can agree on the same mistake. Matching output cannot establish author intent, detect coordinated edits to every copy or predict search rankings.
- The first Open Graph image must agree with the Twitter image. Additional Open Graph images and page overrides are allowed. The audit checks configured site facts and featured placement. It does not reconstruct component usage, verify unrelated custom JSON-LD or inspect files outside the known route paths. It assumes an unchanged tree during the read.
