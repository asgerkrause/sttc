# Save to visible in dev

On an HTML watch event, dev schedules a scan after 1 ms. If only existing pages changed, a fresh Bun process can render and validate staged output during the 50 ms editor window. Before allowing that early build to publish output or an error page, the server waits out that window and compares source and folder stamps again. If they differ, the process discards the result without a reload and the server retries after 50 ms. The retry uses the normal validated build path so sustained saves cannot indefinitely postpone publication.

After a successful page edit, dev prepares one child for the next save. It imports the renderer and waits for permission to start its first and only build. An idle child used 28.3 MiB resident memory in one Linux measurement. Other tracked changes, including root environment files, discard that child. Environment values inherited when dev starts still require a restart to change. Each build owns its lock under a separate PID. Production builds use the same checks and publication path as before.

## Measurements

On Linux x64 with Bun 1.5.0 and headless Chromium, 30 consecutive edits to the synthetic four-route browser fixture gave these times in milliseconds. Each column includes the first save. The baseline was `a962001`.

| Phase | Baseline median | Baseline p95 | New median | New p95 |
| --- | ---: | ---: | ---: | ---: |
| Save to scan start | 50.6 | 52.5 | 1.6 | 1.7 |
| Scan | 2.0 | 2.6 | 2.0 | 2.4 |
| Post-scan overhead including cleanup | 54.6 | 62.3 | 11.2 | 14.0 |
| Renderer through publish | 75.5 | 95.0 | 98.0 | 122.0 |
| Build after scan including overhead | 129.6 | 149.2 | 111.3 | 135.6 |
| Reload to first visible frame | 23.0 | 32.9 | 28.1 | 40.3 |
| Save to first visible frame | 201.2 | 228.6 | 143.5 | 173.0 |

**All 30 saves missed both targets** on each revision. The budgets were 80 ms to visible and 45 ms per build. The first new save took 160.9 ms including a 135.6 ms build. Preparing the process moves startup work before the next save. The renderer time includes the final stamp check.

In 30 separate fresh-process builds with `SNZ_DEV=1` and `--profile`, median renderer time was 64.5 ms. Validation took 14 ms, JavaScript 11 ms, discovery 7 ms and routes 6.5 ms. Publication rounded to 0 ms. Even without process startup or reload, rendering and checking the whole fixture exceeded the build budget.

## Method

1. Start dev on a fresh `createFixture()` from `framework/tests/browser/fixture.ts`. Open `/docs/` once and keep the tab connected to the dev event stream.
2. Wait 100 ms before each synchronous save. Set the SEO title and visible heading to the same unique value, from `Saved 100` through `Saved 129`. Keep the Probe component in the section.
3. Timestamp immediately before writing. In the page, use the first animation frame after DOMContentLoaded where the heading passes `checkVisibility()` with opacity and visibility checks and has positive height. Record `performance.timeOrigin + performance.now()` inside the frame callback. Verify the exact heading and reject stale HTML, route Markdown or route JSON. This measures a frame callback, not physical display latency. Both runs had zero stale results.
4. Record the first scan duration in `check()` and timestamp entry to `runBuild()` and the build ID update. Subtract the renderer's reported duration from that interval to estimate post-scan overhead. Use the middle pair for median and the 29th sorted observation for p95. Phase percentiles are independent.
