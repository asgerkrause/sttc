# Dev edit latency and output parity

From the repository root with Bun and Git history containing `4b90e01`, run

```sh
bun install --frozen-lockfile
bun run browser:install
bun test framework/tests/incremental-benchmark.test.ts
bun test framework/benchmarks/incremental
bun framework/benchmarks/incremental/run.ts --smoke
bun framework/benchmarks/incremental/run.ts
```

Smoke runs one pair per size. Use the last command on an idle machine for 30 sequential pairs per size, alternating which revision goes first. The runner archives `4b90e01c25ed2f0b6df65f6e249694566fe3920f` and committed `HEAD`. Commit renderer edits first. Repeat under each Bun version. The [existing performance benchmark](../README.md#paired-visitor-and-editor-measurements) keeps its original baseline.

Each side starts a new dev server, site and Chromium context. The 4 and 1,000 authored pages include home, 404, rooms and 1 or 997 children. After cold startup, edit the rooms paragraph twice in the same session (first, warm), change the parent title and heading, then edit a shared component. The last two edits exercise child breadcrumbs and shared output. Each step compares the entire dev output tree, including binary bytes, with a checked full build of a fresh source copy on that revision with `SNZ_DEV=1` and fixed `SOURCE_DATE_EPOCH`. These comparisons run outside the timed interval, so this measures separated saves. The test substitutes actual old aggregate and child files to prove mismatches fail.

Before timing each size, pair `0` runs all four edits on both revisions in separate untimed sessions. Before saving, the runner builds a clean reference and lists added, changed and removed outputs. At the event it reads `llms-full.txt`, the first child and the parent first, checks the expected changes, then compares every path and byte. It checks again after the browser catches up. Timed pairs keep only the post-frame comparison so the directory scan cannot delay automation. Reads are sequential. A repair that finishes before its file is read can escape detection, especially on broad changes. Include that limit with any speedup claim.

Run `bun test framework/benchmarks/incremental` locally after `bun run browser:install` before accepting integration timings. CI does not run this directory. The tests cover a same-document patch, stale generation, delayed aggregate repair and a 1,000-page case with a 30 ms Markdown repair in a separate process.

- `readyMs` runs from dev process launch through a successful readiness request.
- Edit clocks start immediately before the synchronous source write. `publishedMs` ends at receipt of the dev build event on a separate SSE connection. It includes watcher and publication overhead. The stream must first acknowledge the current generation. A fresh request must then serve a different generation and the new text. A browser patch alone cannot pass.
- `frameMs` uses the first in-page animation callback observing the new visible text in the viewport. This estimates a paint opportunity, not physical display time. The shortest of five round trips maps Chromium time to Bun time at the midpoint. Inspect `roundTripMs` for clock uncertainty. A changed document time origin identifies reloads. Same-document changes count as patches.
- `automationMs` ends when Playwright returns the matching frame handle. It can include extra polling or navigation delay.

The printed directory retains `raw.jsonl` with revisions, environment, load, pair IDs, generations, updates, file counts and timings. A failed sample stops the run and preserves scratch and diagnostics. Successful scratch sites are removed. Complete runs report medians and nearest-rank p95 for durations and paired baseline/candidate ratios. Speedup p5 shows the slower tail and p95 the faster tail. `misses10x` counts individual 1,000-page warm pairs below 10× separately for publication and frame. A smoke run only checks the harness.

## Created starter and second baseline

Use a checkout containing both historical commits. `--baseline` accepts an unambiguous 7–40 digit hexadecimal commit hash. The default stays `4b90e01`. The first command checks the harness. The second requires a candidate that patches.

```sh
bun framework/benchmarks/incremental/run.ts --starter --baseline 2287ebe --smoke
bun framework/benchmarks/incremental/run.ts --starter --baseline 2287ebe --expect-update patch
```

Each archive runs its own `sttc create` once. The runner compares every created `src/` path and byte, requires default Lenis scrolling and copies each untouched project for each session. It runs that revision's dev and build entry points directly. Package installation and creation time are excluded. The child Bun version must match the runner. Both versions and both full commit hashes appear in the first raw record.

Only the text of the first hero paragraph changes. Pair zero also writes two versions back to back and requires the final save at publication and in the viewport. This checks coalescing within one editor window. It does not simulate a second write during a slow build. The starter prioritizes the aggregate and home HTML at publication. Timed first and warm saves report patch and reload counts by side. `2287ebe` reloads. Use `--expect-update reload` to assert that behavior on a candidate or `--expect-update patch` to require same-document updates, including preflight. The observer checks exact text, visibility and viewport intersection. It cannot detect every overlay or prove that application state survived.

## Opt-in performance verdict

Run both commands against the same committed candidate on Bun 1.5.0. Each exits nonzero on a miss and records failing metrics in its own raw file.

```sh
bun framework/benchmarks/incremental/run.ts --gate
bun framework/benchmarks/incremental/run.ts --gate --baseline 2287ebe
```

Both runs require 30 pairs per size. Each compares candidate duration medians with its own baseline. Cold readiness and parent and shared publication and frame medians may rise by at most 5% at either size. Against `4b90e01` only, both 1,000-page warm medians of paired baseline/candidate ratios must reach 10×. First saves and p95 remain descriptive. The gate rejects smoke, starter, other revisions and other Bun versions. A smoke sample gives no speedup verdict.
