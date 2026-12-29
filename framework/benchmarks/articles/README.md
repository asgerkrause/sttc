# Tide Log editorial smoke

Run from the checkout with Git, Chromium system libraries and Bun 1.5.0 or 1.4.4.

```sh
bun install --frozen-lockfile
bun run browser:install
bun framework/benchmarks/articles/run.ts --smoke
```

The printed temporary directory holds the sites, 16 viewport PNGs and a successful run’s `report.json`. The two sites start with identical synthetic Markdown files for 1,000 days of harbor observations. Both render a home page, a 404, a date-ordered index at `/insights/`, linked articles and JSON Feed 1.1 at `/feed.json`. STTC uses the checkout CLI, posts collection and generated feed. Astro uses the marketing fixture’s frozen install, glob loader, content collection, static paths, Markdown renderer and a feed endpoint.

Change only the title in `content/posts/watch-500.md` once per site, from “Harbor watch 500” to “High water at watch 500”. Rebuild in place. Copy only edited source into a fresh directory, reinstall Astro from the same lock and build again. Require identical sorted paths and file bytes across each stack’s edited and fresh output via SHA-256.

- All three builds must match the expected article titles, headings, descriptions, canonicals, dates, formatted readings, return links, ordered index links and complete feed. The HTML checks assume the fixture’s simple markup.
- Before and after editing, Chromium follows the changed link and returns to the index on loopback at 390 × 844 and 1440 × 844. Check headings, link count, destination, visible reading, overflow and request errors. Index captures scroll to the edited link.
- Substitute the original article, index and feed separately after rebuilding. Each must fail its own assertion. Restore each file before the next control.

## Reading the report

Source effort counts bytes per site file and total Markdown bytes before editing. It excludes dependencies, lockfiles, harness and output. Implementation time and agent effort are unknown. The checkout supplies STTC, so its consumer install time is unknown. Astro installation may use Bun’s package cache.

Milliseconds cover one process start through exit per phase, Astro first, excluding source writes and grading. Both rebuilds use full production build commands. STTC includes its checks, RSS and additional discovery files. Tree bytes include those extras. Page bytes use Chromium’s encoded response body sizes per local request, excluding headers. They cannot predict CDN traffic.

This fixed-order smoke provides no timing trials, editor latency evidence or speed ranking. The #117 protocol is separate. Launch checks, real domains, social images, deployments and other browsers remain untested.
