# Save to visible in dev

The first HTML watch event starts a fresh Bun process during the 50 ms window for editor writes. The process imports the renderer, then waits for the server to finish scanning. Only edits to existing HTML pages under `src/pages/` use that process. If the scan finds other changes, including root environment files, the server discards it. A spurious event can therefore start a process without running a build.

Every build has its own PID and module cache. The existing lock code can recover a dead renderer's lock while respecting a live owner. The renderer still generates discovery, validates the whole site and publishes staged output before reload. Production builds are unchanged.

## Measurements

On Linux x64 with Bun 1.5.0 and headless Chromium, 30 consecutive edits to the synthetic four-route browser fixture gave these times in milliseconds. Each column includes the first save. The baseline was `a962001`.

| Phase | Baseline median | Baseline p95 | New median | New p95 |
| --- | ---: | ---: | ---: | ---: |
| Save to scan start | 50.5 | 65.1 | 51.1 | 55.3 |
| Scan | 1.5 | 8.5 | 1.8 | 10.4 |
| Post-scan overhead including cleanup | 40.1 | 89.9 | 8.4 | 29.1 |
| Renderer through publish | 72.0 | 151.0 | 75.5 | 129.0 |
| Build after scan including overhead | 109.2 | 218.8 | 86.9 | 140.0 |
| Reload through visible heading | 36.8 | 97.9 | 32.3 | 74.4 |
| Save to visible | 198.3 | 323.5 | 174.9 | 278.0 |

Both revisions missed the 80 ms visible and 45 ms build targets on all 30 saves. Process startup overlaps the save window. Counting the whole child lifetime from spawn through exit gives 142.1 ms median and 201.7 ms p95. A separate earlier run of the same change measured 180.7 ms median and 312.4 ms p95 to visible, with 84.0 ms median and 151.0 ms p95 after the scan.

## Method

1. Start dev on a fresh `createFixture()` from `framework/tests/browser/fixture.ts`. Open `/docs/` once and keep the tab connected to the dev event stream.
2. Wait 100 ms before each synchronous save. Set the SEO title and visible heading to the same unique value, from `Saved 100` through `Saved 129`. Keep the Probe component in the section.
3. Time from immediately before writing through the reloaded document's DOMContentLoaded and Playwright's exact heading visibility check. This measures a visible element, not physical display latency. Reject stale HTML, route Markdown or route JSON after each save. Both runs had zero stale results.
4. Record scan duration in `check()` and timestamp process spawn, entry to `runBuild()` and the build ID update. Subtract the renderer's reported duration from that interval to estimate the overhead remaining after the scan. Use the middle pair for median and the 29th sorted observation for p95. Phase percentiles are independent.
