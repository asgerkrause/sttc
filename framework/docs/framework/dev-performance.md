# Save to visible in dev

On an HTML watch event, dev schedules a scan after 1 ms. If only existing pages changed, a fresh Bun process can render and validate staged output during the 50 ms editor window. Before allowing either publication or an error page, the server waits out that window and compares source and folder stamps again. If they differ, the process discards the result without a reload and the server retries.

After a successful page edit, dev prepares one child for the next save. It imports the renderer and waits for permission to start its first and only build. An idle child used 28.3 MiB resident memory in one Linux measurement. Other tracked changes, including root environment files, discard that child. Each build owns its lock under a separate PID. Production builds use the same checks and publication path as before.

## Measurements

On Linux x64 with Bun 1.5.0 and headless Chromium, 30 consecutive edits to the synthetic four-route browser fixture gave these times in milliseconds. Each column includes the first save. The baseline was `a962001`.

| Phase | Baseline median | Baseline p95 | New median | New p95 |
| --- | ---: | ---: | ---: | ---: |
| Save to scan start | 50.4 | 51.6 | 1.5 | 2.3 |
| Scan | 1.5 | 2.5 | 1.6 | 4.7 |
| Post-scan overhead including cleanup | 37.3 | 49.8 | 8.7 | 20.3 |
| Renderer through publish | 75.0 | 89.0 | 81.5 | 113.0 |
| Build after scan including overhead | 111.4 | 130.2 | 92.0 | 133.3 |
| Reload through visible heading | 31.4 | 54.0 | 47.2 | 100.2 |
| Save to visible | 195.9 | 219.6 | 147.6 | 222.4 |

**All 30 saves missed both targets** on each revision. The budgets were 80 ms to visible and 45 ms per build. The first new save took 170.4 ms including a 121.6 ms build. Earlier trials measured 145.0 ms median to visible and 114.5 ms per build without a prepared child, then 123.0 ms and 91.5 ms with one. Reload time varied across runs. The final visible p95 exceeded the baseline by 2.8 ms. Preparing the process moves startup work before the next save. The renderer itself took 6.5 ms longer at the median than the baseline, including the final stamp check.

In 30 separate fresh-process builds with `SNZ_DEV=1` and `--profile`, median renderer time was 64.5 ms. Validation took 14 ms, JavaScript 11 ms, discovery 7 ms and routes 6.5 ms. Publication rounded to 0 ms. Even without process startup or reload, rendering and checking the whole fixture exceeded the build budget.

## Method

1. Start dev on a fresh `createFixture()` from `framework/tests/browser/fixture.ts`. Open `/docs/` once and keep the tab connected to the dev event stream.
2. Wait 100 ms before each synchronous save. Set the SEO title and visible heading to the same unique value, from `Saved 100` through `Saved 129`. Keep the Probe component in the section.
3. Time from immediately before writing through the reloaded document's DOMContentLoaded and Playwright's exact heading visibility check. This measures a visible element, not physical display latency. Reject stale HTML, route Markdown or route JSON after each save. Both runs had zero stale results.
4. Record the first scan duration in `check()` and timestamp entry to `runBuild()` and the build ID update. Subtract the renderer's reported duration from that interval to estimate post-scan overhead. Use the middle pair for median and the 29th sorted observation for p95. Phase percentiles are independent.
