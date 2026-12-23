---
name: snz-launch
description: Use when preparing an STTC site for preview, production deployment, or client handoff.
---
<!-- @snz-skill snz-launch 63528e3dc0823b01f8b828a05122c7ec6483d5ea70a9b03d5dd20233a6792d00 -->

# STTC Launch

## Principle

A passing build is not launch approval. Production readiness combines deterministic checks with human review of content, accessibility, metadata, and deployment configuration.

## Workflow

1. Read `AGENTS.md` and inspect `src/site.json`, `vercel.json`, routes, the 404 page, navigation, and public media sources.
2. Confirm the production HTTPS URL, locale, site description, OG source, page titles/descriptions, internal links, and intended canonical paths.
3. Review image alternatives by meaning: informative images need useful alt text; decorative images use `alt=""`.
4. Unset `SNZ_DEV`. Run `bun run typecheck` and `bun run check --json --launch` on the source being delivered. Require both commands to exit zero and one valid version 1 `check` result with `outcome: "success"`, empty errors and a warnings array. Never use `--skip-build` for handoff.
   - Review warnings for duplicate IDs, missing author profiles and stale product paths. Check the same facts in the page, JSON-LD, route JSON, Markdown and applicable feeds.
   - Verify draft exclusion, unlisted routes and truthful editorial dates. Leave business claims and crawler policy to the site owner.
5. When Lighthouse is available, measure against `bun run preview` or an authorized production origin. Report a skipped measurement. Dev reloads, compression and caching affect the score.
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
