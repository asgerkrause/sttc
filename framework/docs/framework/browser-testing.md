# Browser behavior gate

Run from the repository root:

```sh
bun install --frozen-lockfile
bun run browser:install
bun run test:browser
bun run test:browser --seeds
```

Linux CI adds `--with-deps` to `browser:install` to install Chromium system libraries. The installer runs as `bun node_modules/playwright-core/cli.js`, never through a Node shebang or `bunx`. Preview inherits the running Bun executable. The gate asserts `process.versions.bun` and prints its executable/version. `playwright-core` is pinned to `1.61.1`, development-only, with no transitive package dependencies; no starter or runtime dependency changes. Its matching headless Chromium binary lives in Playwright's cache. `PLAYWRIGHT_SKIP_BROWSER_GC=1` preserves unrelated cached browser versions.

Compatibility evidence: on macOS arm64, both Bun **1.4.0** and **1.4.4** ran the full suite and seeded checks using Chromium **149.0.7827.55**. A separate Bun 1.4.0 spike first served a local page, launched Chromium, and awaited a heading assertion. The installer also completed under Bun 1.4.0. This is empirical compatibility, not a claim of official Bun support. Playwright documents version-matched binaries in its [browser installation guide](https://playwright.dev/docs/browsers). Linux CI runs both Bun 1.4.4 and 1.5.0.

The gate builds one synthetic project with home, docs, and a 404 page in a system temporary directory. It uses the real build API, runtime, starter Lenis bootstrap/vendor/CSS, and existing preview server. Preview binds loopback on an ephemeral port; the runner reads the announced port and awaits a successful HTTP response. Preview cases use a fresh browser context restricted to that origin, a fixed viewport, condition-based waits, and error/console capture. The reconnect case opens a fresh page against the dev server and checks its event requests and recovered content. One Chromium worker runs sequentially with no retries. Contexts, browser, preview process, and fixture are cleaned up on success or failure.

Checks cover:

- Header and main lifecycle mounts exactly once, one page event, click tracking and direct `snz.track()` payloads.
- Every registered mount function running once per root, first states for late visibility subscribers, and nested page handlers running once.
- Bundled external `@import` rules rendering like the unbundled source, layer order included.
- Keyboard disclosure opening, Escape closing and focus return, same-page anchor closing and scrolling.
- Visible keyboard focus on a native summary and a link inside the open panel, using both project CSS copies with JavaScript off.
- Direct `/docs/` loading its script and CSS, full-document native link navigation, and the site's missing-page content with HTTP 404.
- Dev reload recovery when an error document connects after its route has already been repaired.
- A single save updates the visible heading on `/docs/`, its Markdown and its route JSON. The reported time includes the browser harness and ends when the heading is visible.
- Content and links with JavaScript disabled.
- Reduced-motion native scrolling with JavaScript enabled; the normal-motion control must activate real Lenis.

`--seeds` temporarily damages only generated fixture assets, requires the corresponding behavioral assertion to fail, and restores each file in `finally`. Seeds cover duplicate mounts, a caught lifecycle exception, duplicate page events, disabled Escape, removed Escape focus, bypassed reduced-motion guard, and a directory-relative broken script URL. Seed matching requires exactly one target; changed bundler output fails visibly instead of silently skipping a seed.

With `--seeds`, the runner also creates a separate site from the packed STTC package and builds the [signup and booking example](./marketing-recipe.md). To run only these two checks after installing Chromium, run `bun framework/tests/browser/marketing-recipe.ts` from the repository root.

The loopback server checks the synthetic address and requires a session for booking. It sends no email and reserves no seats. Chromium checks keyboard validation and retry after HTTP 422, a simulated network failure, HTTP 202 and a mismatched receipt. Only a matching HTTP 201 receipt moves focus to the confirmation and triggers one `signup_confirmed` or `booking_confirmed` event. Repeat submissions while pending or confirmed produce no extra requests or conversions.

Ordinary `bun test framework/tests` and `bun run framework:verify` require no browser installation. CI runs `bun run test:browser --seeds` on Bun 1.4.4 and 1.5.0. Release verification runs it on Bun 1.4.4 before publication. For release/integration acceptance, run **both** `bun run framework:verify` and `bun run test:browser --seeds`, plus the separate typecheck.

Local disk cost measured approximately 12 MB for `playwright-core` and 203 MB for the selected Chromium headless shell, excluding shared browser cache support files. Downloads and Linux system library sizes vary. This gate does not certify accessibility, Safari/Firefox, mobile hardware, deployment headers, or every browser lifecycle.
