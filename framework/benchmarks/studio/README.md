# Phase Fold · studio fixture v1

Build a two-page identity for a fictional motion studio. Home introduces Phase Fold. The Orbit Radio case explains the fifteen loops in its ident. Keep one call booking form on each page. Show the artwork beside the copy on desktop and above it on mobile. Let it turn into place once in 900 ms. Show the final still immediately for reduced motion.

The only edit changes the case link from “Case study” to “Orbit Radio” in the shared shell or layout. Both routes must reflect it. The copy and markup in `site.ts`, original `orbit.svg`, `studio.css` and `booking.js` are the frozen inputs for both builds.

## Run locally

From the repository root with Bun 1.5.0 or 1.4.4, Git and Chromium system libraries available, run

```sh
bun install --frozen-lockfile
bun run browser:install
bun framework/benchmarks/studio/run.ts --smoke
```

The runner prints a fresh temporary directory. Keep its `report.json`, generated sites and 32 full-page PNGs together. Exit zero requires all checks and matching screenshots and element bounds for every pair. A differing pair fails after writing both inventories and screenshot hashes.

- The runner creates the STTC starter with this checkout’s CLI and builds with that CLI. Astro uses the marketing fixture’s unchanged package and lockfile. Both serve production output through its IPv4 loopback preview.
- Chromium checks both routes at 390 × 844 and 1440 × 844 before and after the edit. It samples the artwork transform at both ends and captures the final frame in both motion modes. Bounds must stay fixed across modes. Compare PNG hashes within each mode because Chromium can rasterize a transformed layer differently. It checks visible text, bounds, responsive placement and the computed outline on each keyboard target, including the retry button and receipt.
- Playwright intercepts only the preview origin’s `/booking` as a fake endpoint. All other requests must be same-origin reads. Submit `visitor@example.invalid` by keyboard, reject with HTTP 503, restore button focus, retry and hold the reply. Require zero conversions until HTTP 204, then focus the receipt. Repeat submission while pending and after success. Require exactly two POSTs and one local `studio:booked` event through 100 ms after the final attempt.
- On mobile home in each build, remove copy, overflow the image, animate under reduced motion, suppress the receipt outline with `outline: none` and dispatch an extra conversion. Each must trip its own assertion.

## Interpret the evidence

This is a fixture control. One fixed-order sample per phase supports reproduction only. The initial build starts in a fresh site. The second runs a full build in place after the label write. Milliseconds cover process start through exit, excluding the edit itself, browser checks and setup. STTC includes its build checks and discovery output. Astro serves the shared CSS and JS directly. Astro install time can use Bun’s package cache. STTC install time is unknown because the checkout supplies the CLI.

Source effort counts bytes by written site file before the edit, excluding untouched starter files, dependencies, tooling and generated output. Transfer inventory uses Chromium Resource Timing for the document and resources before booking. Transfer sizes include estimated headers on local HTTP. They do not predict compressed CDN traffic.

Implementation hours, fresh consumer install comparisons, agent effort, timed trials, launch readiness, other browsers, assistive technology and real delivery remain unmeasured. No deployment, analytics service or external form submission is involved.
