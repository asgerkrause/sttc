# Save to visible in dev

On an HTML watch event, dev schedules a scan after 1 ms. If only existing pages changed, a fresh Bun process can render and validate staged output during the 50 ms editor window. Before allowing that early build to publish output or an error page, the server waits out that window and compares source and folder stamps again. If they differ, the process discards the result without a reload and the server retries after 50 ms. The retry uses the normal validated build path so sustained saves cannot indefinitely postpone publication.

After each successful build, including startup, dev starts one child with the server’s Bun executable. The server prints the URL without waiting for the renderer import to finish. An immediate save can still pay part of that cost. The child waits on stdin for its first and only build and exits on EOF when dev stops. This reserves memory even before the first edit. An idle child used 28.3 MiB resident memory in one Linux measurement. Other tracked changes, including root environment files, discard that child. Environment values inherited when dev starts still require a restart to change. Each build owns its lock under a separate PID. Production builds use the same checks and publication path as before.

When a checked snapshot is available and the last scan found at least 256 HTML files under `src/pages/`, the waiting child also renders one disposable page in memory. This exercises component expansion, SEO, page checks and Markdown conversion with a fixed site and year. It opens no project files and never uses the result. A failed preparation still leaves the real build and its diagnostics intact. A replacement child started on demand skips preparation.

The file count estimates output scan work. A public page normally adds HTML, JSON and two Markdown files. At 256 pages that is about 1,024 files. Smaller edits often finish staging within the 50 ms editor window already. Preparing the renderer costs CPU and resident memory even if no edit follows. A save during preparation waits for it to finish.

## Warm body edits

After a checked dev build, the server keeps the shell, titles, script inputs, image metadata and route fingerprints in memory. A fresh child can reuse them for one existing public page when its head, tags, component inputs and discovery metadata agree. It composes that page again, including heading IDs, and compares its check results with the last validated HTML. It also checks output file stamps and rebuilds the project CSS and app in staging to catch changed imports, package resolution and public environment values.

A hit replaces four files under the build lock. They are the route HTML, both Markdown copies and `llms-full.txt`. Dev holds requests during replacement. The child confirms success after validation, publication, snapshot refresh or invalidation, stage cleanup, lock release and removal of the previous error banner. Dev can then announce the build while that child exits. Only the confirming child’s snapshot can seed the next edit. Each file replacement is atomic. An independent process reading `dist` directly during publication could see different revisions across files. Dev rolls back ordinary write failures. If the publisher exits without confirming success or reporting a build error, dev keeps requests on hold through a full rebuild, even for exit code zero. Before permission, a child exit reports a build error and leaves the previous output available. A published error banner lasts until a successful build replaces it, including a build run outside dev. If repair fails silently, dev returns HTTP 500 until it can confirm a new build.

A cache miss runs a full build. Examples include a new or deleted page, multiple changed files, a changed SEO title, route scripts or styles, template syntax, a changed component attribute, an ambiguous section in `llms-full.txt`, and an unexpected output change. A full build reloads the document on success except for verified project stylesheet changes.

### Same-document text updates

On a validated single-page publication that kept the same output directory, dev includes the route and both build IDs in its reload event. Eligible tabs fetch their HTML once on load and once per matching event. The client checks the served generation and compares the previous document with the live DOM. It tries one text substitution under the main element in a detached copy. The entire result, including the updated build ID, must match the new document before the client changes a live text node. The extra requests and client code run only in dev.

This preserves form values, focus, selection direction and browser scroll anchoring. When text above the viewport grows, the browser can adjust the scroll offset to keep the current line in view. Selection offsets in shortened text clamp to its new length. After a patch the event stream reconnects with the new build ID. A missed publication, overlapping update, failed request, changed URL or stale document reloads the tab. Build failures still reload into the error page.

The created starter can keep its document with default Lenis scrolling, native scrolling or reduced motion. Dev recognizes the exact starter speculation rules and the hashed router. It checks the bytes served for each loaded scroll script against pinned SHA-256 digests in `framework/dev.ts`. A matching response carries a `Server-Timing` marker that the client reads through Resource Timing. This needs no extra script requests. Missing or ambiguous timing evidence forces a reload. Updating either starter script requires reviewing its DOM effects and updating the matching digest.

Dev compares the live document with a detached copy that includes the expected Lenis stylesheet, script and classes. Only when the router is present does dev mirror its same-origin navigation updates on that copy. It sets `aria-current="page"` on matching links and removes `aria-current` from other same-origin navigation links. With `"runtime": "none"`, dev compares the navigation exactly as built. The two served documents still have to match after just the text and build ID substitution. A heading with a stable ID can patch. A changed generated anchor reloads.

Expect a reload for a missing or incorrect current link, a toggled disclosure, an active Lenis animation, an unexpected class or script, a component mount, editable content, changed markup or multiple text edits. The seeded Chromium gate checks consecutive edits and request counts on the created home page and a stateful directory route, compares fresh documents, and exercises fallback, stale responses and recovery after failed validation.

### Same-document stylesheet updates

Edits confined to existing `src/styles.css` and `src/styles/**/*.css` files keep the 50 ms editor window and run a full checked build. Dev compares each output tree with its own publication snapshot before and after reading assets. Exactly one project bundle must change its hashed name. Every other file under `dist/assets/` must keep its name and SHA-256 digest, including raw files, scroll scripts and Lenis CSS. Dev rechecks the sources after publication. Missing evidence, mixed edits, retries and repairs use the usual reload path.

Each eligible tab checks both build IDs and the entire served document with only the project link and build ID substituted. The old sheet stays active while the new link loads beside it with `media="not all"`. After the load event, dev checks the URL, generation, live DOM, link positions and Lenis state again. It activates the link in place and removes the old one before reconnecting. This preserves cascade order and leaves focus, selection, input values and scrolling under browser control. CSS that changes layout can still move content. A failed load, five-second timeout, overlapping build or unexpected mutation discards the pending link and reloads.

Dev reloads if either project sheet declares a font face, even inside a layer, or retains an import. A stylesheet load can finish before its fonts load. In Chromium, swapping an unchanged face on a color edit briefly shortened a long page and moved the reader from 5,207 px to 4,486 px. Reloading kept the bottom offset at 5,207 px across four edits.

With no connected event stream, dev skips the extra checks. Above 1,024 output entries (including directories) or 8 MiB of companion files per tree, dev falls back to reload. Below these limits it still walks the output and reads companion files twice per save.

Before adding the limits, on Linux x64 and Bun 1.5.0, 30 consecutive edits to a freshly created starter read eight companion assets (27,141 bytes) twice per save. Timing both asset checks together, including output stamps, gave 18.1 ms on the first save, 3.2 ms median and 5.7 ms p95 across all 30. Save to reload event took 197.4 ms median and 232.1 ms p95. Other edits skip these asset reads.

Small local samples on Bun 1.5.0 showed a slowdown on larger sites. The table gives save-to-event ranges in milliseconds. The first two columns come from independent review. The last repeats the probes after adding the limits. Both large fixtures now reload. These runs were unpaired and cannot establish a 5% performance margin.

| Starter addition | Saves per version | Before CSS updates | Unbounded checks | With limits |
| --- | ---: | ---: | ---: | ---: |
| 200 MiB of video | 4 | 279–354 | 706–755 | 279–361 |
| 1,000 pages | 6 | 908–981 | 1,000–1,160 | 877–977 |

### 1,000-page comparison

On Linux x64, run the `routes` fixture from `framework/benchmarks/bench.ts` at scale `1000` (plus its 404). Start separate dev servers for `4b90e01` and this change. Connect to each event stream before editing. Replace `Deterministic body 0-0.` in the home page's first Card with `Probe 1.` through `Probe 11.`, alternating which server goes first. Time from immediately before the synchronous save through the `reload` event. Between pairs, build a third copy from scratch with `SNZ_DEV=1` and compare every path and byte against both servers. This measures validated publication. Browser rendering is a separate interval.

Each cell shows baseline → incremental in milliseconds. Startup ends when dev prints its URL. The first edit is separate. Warm medians use the middle pair of ten saves. With ten samples the nearest-rank p95 is the slowest save. A miss means the individual warm pair fell short of 10×.

| Bun | Startup | First edit | Warm median | Warm p95 | Median speedup | Warm misses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1.4.4 | 1512 → 1244 | 1286 → 145 | 1294 → 98.5 | 1717 → 133 | 13.1× | 1/10 |
| 1.5.0 | 1140 → 1244 | 1334 → 123 | 1225.5 → 112 | 1430 → 145 | 10.9× | 1/10 |

The earlier `built` log line excludes child cleanup. From save to that line, the warm median fell from 1,172.5 to 87 ms on Bun 1.4.4 (13.5×) and from 1,090.5 to 99 ms on Bun 1.5.0 (11.0×).

All 22 paired saves matched all 4,012 files per build. Bun 1.4.4 missed 10× on the first edit. Bun 1.5.0 started 104 ms slower in this single startup sample.

Warm publication samples in save order, in milliseconds

- Bun 1.4.4 baseline — 1168, 1207, 1717, 1428, 1341, 1253, 1210, 1350, 1335, 1252
- Bun 1.4.4 incremental — 133, 93, 104, 102, 87, 86, 102, 90, 95, 116
- Bun 1.5.0 baseline — 1140, 1232, 1430, 1297, 1202, 1096, 1219, 1370, 1108, 1252
- Bun 1.5.0 incremental — 104, 114, 114, 110, 107, 96, 118, 145, 102, 119

## Earlier four-route measurements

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
