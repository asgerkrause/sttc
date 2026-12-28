# Marketing reference sites · #104 r1, A6

Both stacks delivered both synthetic briefs locally, including the title change. This calibration tests feasibility. The [frozen protocol](README.md) reserves agent delivery time and first-pass acceptance for separately authorized matched trials. The half-time target remains unmeasured.

## Reproduce

From a clean checkout, run these commands with Bun `1.4.4` and `1.5.0`. Package and browser installation need the registry or a populated cache. The previews bind only to IPv4 loopback.

```sh
bun install --frozen-lockfile
bun run browser:install
bun test framework/tests/marketing-benchmark.test.ts framework/tests/marketing-sites.test.ts
bun framework/benchmarks/marketing/seeds.ts
bun framework/benchmarks/marketing/sites/run.ts
```

The [runner](sites/run.ts) prints a fresh temporary directory first. Keep it private. It contains local paths and synthetic inputs. Each stack starts each brief from its own source copy. A new process builds each phase in a fresh directory. The runner stops the initial server, edits one JSON field, audits the source trees and serves the rebuild on a fresh port. Both use the same Bun file server with a direct `308` from `/old/` to `/offer/`.

- Check `run.json` for the checkout revision, Bun version and preview command. See `astro/install.*` for the isolated frozen install.
- Under each `<stack>/<brief>/`, review `before/`, `after/` and `title.diff`. Only `src/data/copy.json` changes. Kiln replaces “resident” with “visiting”. Tide replaces “North” with “South”.
- Under `initial/` and `edited/`, inspect `dist/`, `build.*` and `grade.*`. Each command records its arguments, directory, elapsed milliseconds, exit code and both streams. The runner requires exit zero and matching grader JSON. Each `result.json` includes the origin, Chromium version and output SHA-256 over sorted relative paths, lengths and file bytes.
- Compare each width’s PNGs, focus captures and keyboard logs. The keyboard pass tabs through every link and control, checks visible outlines, opens contact and retries with Enter. Only the browser intercepts submissions and events. A standalone static preview has no live backend.

## Setup and gaps

Both implementations share the initial copy, system fonts, CSS and form handler. Each reads the story title at build time for the home link, heading and document title. Neither needs a CMS for this edit.

- **STTC** uses the checkout CLI, one shell, four route files, a required 404 and generated site settings. Route data and `<SEO>` supply metadata. The renderer writes the sitemap. Two early builds rejected a script in the route body and head. Moving the handler to `src/app.js` fixed both. A third build exposed the missing 404. STTC also reports the absent optional OG image. These fixtures cover the brief, with no production launch check.
- **Astro** uses one rest route with four static paths and one XML endpoint. The template supplies the canonical. This fixture repeats the route list in the endpoint. Sharing the list with the template would prevent drift. The first CLI path missed the extra brief directory. The corrected command resolves the pinned `astro@7.5.3` from the scratch install. The Bun `1.4.4` install reported 188 packages on Linux x64. Its [private manifest](sites/astro/package.json) and lock stay outside the root workspace and consumer package.
- **Asset handling** differs by fixture. Astro copies the CSS and contact script unchanged from `public/`, bypassing its asset pipeline. STTC bundles and hashes both entries. These choices limit comparisons of build times and output sizes.
- **Shared work** includes the redirect rule, form validation, retry state, receipt and conversion signal. The static builds alone supply neither permanent HTTP redirects nor lead storage. The mocks do not exercise provider configuration, delivery or persistence. Setup work was shared and untimed. Process durations include local load and cache effects.

## Review

Codex reviewed Chromium `149.0.7827.55` captures with stack identity visible. Each cell covers both 390×844 and 1440×844. The URL grade includes direct loads, navigation, discovery, failure and retry, and the conversion check.

| Stack and brief | Phase | URL | Copy | Brand | Hierarchy | Keyboard |
| --- | --- | --- | --- | --- | --- | --- |
| Astro Kiln | Initial | pass | pass | pass | pass | pass |
| Astro Kiln | Edited | pass | pass | pass | pass | pass |
| STTC Kiln | Initial | pass | pass | pass | pass | pass |
| STTC Kiln | Edited | pass | pass | pass | pass | pass |
| Astro Tide | Initial | pass | pass | pass | pass | pass |
| Astro Tide | Edited | pass | pass | pass | pass | pass |
| STTC Tide | Initial | pass | pass | pass | pass | pass |
| STTC Tide | Edited | pass | pass | pass | pass | pass |

Kiln pairs a clay-colored wheel motif with large serif headings. Tide uses a compact inventory grid and monospaced details. The new titles fit at both widths. The fleet price wraps on mobile without clipping. Offer details and the primary action remain visible. A dark outline follows keyboard focus, and retry returns focus to Send. Success changes Send to Sent, locks the email field and focuses the receipt.

## Recommendation

1. Document a single STTC example that shares route JSON across a listing and SEO, wires a form through the app entry, and includes the required 404. This addresses the observed setup errors without adding runtime code to consumer sites.
2. Keep redirect and submission checks in local hosting examples. Revisit framework support only if independent trials repeatedly lose time on those integrations. This leaves real hosting configuration with the project.
