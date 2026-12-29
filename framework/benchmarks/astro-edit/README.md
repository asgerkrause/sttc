# Local STTC and Astro edit comparison

Run from a clean committed checkout on one idle machine with Bun 1.5.0 first on PATH.

```sh
bun install --frozen-lockfile
bun run browser:install
bun test framework/benchmarks/astro-edit
bun framework/benchmarks/astro-edit/run.ts --smoke
bun framework/benchmarks/astro-edit/run.ts
```

Smoke checks one pair per size. Only the last command measures 30 sequential pairs per size, STTC first on odd pairs and Astro first on even pairs. Keep compatibility runs separate. Full runs refuse a dirty checkout. Smoke accepts local edits and records only a dirty flag alongside the revision. The runner copies the [marketing fixture's frozen install inputs](../marketing/sites/astro/) to a temporary directory, installs Astro 7.5.3 once with telemetry disabled and uses the running Bun executable for both CLIs. No external pages or marketing trials are involved.

Both sites have 4 or 1,000 authored files including home, 404, rooms and numbered rooms. Each has the same heading, breakfast paragraph, shared arrival notice and 18px system font as its counterpart. Astro uses static pages and imports the notice and CSS. STTC uses the synthetic performance shell, native scrolling and an empty app entry.

## What the milliseconds cover

- `build` starts before CLI spawn in a fresh production tree and ends after exit and output drain. Both must exit successfully and match the expected main content of every HTML route, including the last child. File checks run outside the clock.
- `ready` starts before a separate fresh dev process and ends at the first visible breakfast paragraph on Chromium's first request to `/rooms/`. Both start through their CLIs, including the STTC child server. The runner uses a dedicated POSIX process group per invocation to stop the CLI and its descendants on completion, failure, HUP, INT or TERM. There is no readiness fetch. Each side gets a fresh browser context. Astro runs in the foreground with `--ignore-lock` to prevent automatic backgrounding in agent environments. Its dev toolbar is disabled.
- `first`, `warm` and `shared` start immediately before synchronous writes in that session. Breakfast moves from eight to nine to ten. The shared notice moves check-in from noon to two. Require a new visible frame, the correct heading, paragraph and notice in Chromium, and fresh served markup. The shared edit must also reach `/rooms/1/` without moving that room's breakfast. The checks separate saves and are outside the measured interval.

The [frame observer](../incremental/observe.ts) retains the first animation callback with matching visible text in the viewport. This estimates a paint opportunity. It cannot establish physical display time or detect every overlay. The shortest of five round trips maps Chromium's epoch to Bun's monotonic clock. Inspect `roundTripMs` for uncertainty. A changed document time origin means reload. A patch means same-document update and makes no guarantee about form state.

## Reading the record

The printed directory contains `raw.jsonl` with checkout revision, versions, CPU, load, pair and zero-based order, durations, expected text and update mode. Failures stop the run and retain diagnostics and the failed site. Complete runs include counts, medians (mean of the middle two for even counts) and nearest-rank p95 by size, stack and phase. Report slower results and failed attempts alongside faster ones. A single smoke pair only exercises the harness.

STTC builds and validates the whole site, including discovery, Markdown and JSON outputs. Astro builds static HTML with its own defaults and renders requested routes on demand in dev. There is no extra Astro typecheck or equivalent discovery pipeline. This measures each tool's normal work on matching visible content. It does not measure publication time, complete dev tree parity, browser startup, installation, or delivery effort. OS caches may stay warm. Keep these results separate from the incremental and marketing protocols.

## Verify STTC publication

Both smoke and full runs replay the three edits once per size after all timed pairs finish. After the timed browser closes, a separate process group runs the replay with a fresh Chromium browser. Each size gets its own STTC dev server and browser context. HUP, INT and TERM stop the group, including any running reference build. Before each save, the runner copies only `src/`, applies the next edit to the copy and builds it with `SNZ_DEV=1` in a new directory. This checks equivalence to a fresh build of the same revision. A bug common to both builds can still pass.

The [incremental checks](../incremental/site.ts) compare the complete output paths, types and file bytes twice against that reference. The first scan starts when a separate event stream receives `reload`. It reads aggregate discovery, the observed room, a sibling and expected changes first. The second runs after both the new served generation and the visible frame have been observed. Reads are sequential. A repair before a file is read can escape detection, and the frame can occur during the first scan.

Require exit status zero, a summary in `raw.jsonl` and six successful edit records in `replay.jsonl`. A mismatch stops the run before the summary and retains the failed trees. The failure row includes the dev server exit code, stdout and stderr once the server stops. The replay header defines the boundaries. Each record includes the common file count per scan (`filesPerScan`), generations and update mode. The extra builds space out saves and the reads can delay observation. Use replay times only for diagnosis. They never enter sample counts, medians or p95.
