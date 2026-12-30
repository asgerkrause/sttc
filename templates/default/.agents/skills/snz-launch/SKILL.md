---
name: snz-launch
description: Use when preparing an STTC site for preview, production deployment, or client handoff.
---
<!-- @snz-skill snz-launch eaba2bcd3eced4210b4bf7e5cc60fe307245b86d777bb01407f99ea4831b8763 -->

# STTC Launch

## Principle

A passing build is not launch approval. Production readiness combines deterministic checks with human review of content, accessibility, metadata, and deployment configuration.

## Workflow

1. Read `AGENTS.md` and inspect `src/site.json`, `vercel.json`, routes, the 404 page, navigation, and public media sources.
2. Confirm the production HTTPS URL, locale, site description, OG source, page titles/descriptions, internal links, and intended canonical paths.
3. Review image alternatives by meaning: informative images need useful alt text; decorative images use `alt=""`.
4. Run `bun run typecheck` separately, then `bunx --no-install sttc verify --launch --json` in the trusted project. Verification clears `SNZ_DEV`, runs project loaders, checks one fresh production build, publishes it locally to `dist/` and audits discovery and feeds. A failed stage preserves previous output. A failed audit can leave new output in place.
   - Require both exits zero and one newline-terminated v1 `verify` result with `outcome: "success"`, empty errors, a warnings array, `published: true` and nonnegative integer counts in `discovery.routes` and `discovery.posts`. Stop on missing or incomplete evidence.
   - Review warnings for duplicate IDs, missing author profiles and stale product paths. Check the same facts in the page, JSON-LD, route JSON, Markdown and applicable feeds.
   - Verify draft exclusion, unlisted routes and truthful editorial dates. Leave business claims and crawler policy to the site owner.
5. Run `bun run preview`. Open the changed routes and a nested URL directly in a browser. Check headings, links, keyboard access and the 404. When Lighthouse is available, measure against preview or an authorized production origin. Report a skipped measurement.
6. Fix source only and repeat the failing gate. Never patch `dist/`.
7. Return a report grouped as blockers, warnings, and human-review items. Stop at readiness evidence unless deployment was explicitly requested through an approved deployment workflow.

## Blockers

- Placeholder or non-HTTPS production URL.
- Missing required metadata, OG source/output, route, asset, or accessible name.
- Broken internal links or route collisions.
- A failed launch gate, incomplete result, retained build error or unchanged scaffold description.
- Unknown deployment build command or output directory.

Warnings are not automatic blockers, but each needs a named disposition. Do not waive accessibility, canonical, or content problems because a deadline is near.

## Evidence to return

- Exact commands and exit results.
- Blockers, warnings, and human-review items with owning source paths.
- Deployment configuration checked and whether the site is ready, not ready, or ready with accepted warnings.
