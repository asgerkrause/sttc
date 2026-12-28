# Save to visible in dev

A save to an existing HTML page under `src/pages/` can reuse a Bun worker. The worker starts on the first such save. Each save still runs the complete build, discovery generation, checks and staged publish before the browser reloads. A failed build keeps the last good assets and serves the error page until a repair passes.

HTML watch events bring the next scan forward to 4 ms. Scans still compare the whole source tree. Adding, removing or renaming files, changing another tracked input or retrying a folder move starts a fresh process. Production builds and validation are unchanged.

## Measurements

On Linux x64 with Bun 1.5.0 and headless Chromium, 30 consecutive edits to the synthetic four-route browser fixture gave these times in milliseconds. Each column includes the first save. The baseline was `a962001`.

| Phase | Baseline median | Baseline p95 | New median | New p95 |
| --- | ---: | ---: | ---: | ---: |
| Save to scan start | 50.6 | 51.8 | 4.5 | 4.7 |
| Scan | 2.0 | 3.7 | 1.6 | 2.1 |
| Process or worker overhead, including cleanup | 43.2 | 61.0 | 2.0 | 3.5 |
| Renderer through publish | 75.0 | 98.0 | 32.5 | 41.0 |
| Build including overhead | 119.3 | 151.4 | 34.7 | 44.3 |
| Reload through visible heading | 30.3 | 43.2 | 29.3 | 41.6 |
| Save to visible | 205.6 | 237.4 | 70.8 | 92.3 |

Both medians met the targets. **7 of 30 saves exceeded 80 ms to visible** and **1 of 30 builds exceeded 45 ms**. The first save took 168.3 ms including a 115.8 ms build. All 30 baseline saves exceeded both budgets. Larger sites still pay for rendering and validating every route.

## Method

1. Start dev on a fresh `createFixture()` from `framework/tests/browser/fixture.ts`. Open `/docs/` once and keep the tab connected to the dev event stream.
2. Wait 100 ms before each synchronous save. Set the SEO title and visible heading to the same unique value, from `Saved 100` through `Saved 129`. Keep the Probe component in the section.
3. Time from immediately before writing through the reloaded document's DOMContentLoaded and Playwright's exact heading visibility check. This measures a visible element, not physical display latency. Reject stale HTML, route Markdown or route JSON after each save. Both runs had zero stale results.
4. Record scan duration in `check()` and timestamp entry to `runBuild()` and the build ID update. Subtract the renderer's reported duration from that interval to estimate startup, dispatch and cleanup together. Use the middle pair for median and the 29th sorted observation for p95. Phase percentiles are independent.
