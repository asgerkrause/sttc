# Rehearse a static Astro migration

Run the installed CLI from a trusted directory outside the Astro project.
Bun can load configuration and preloads from its working directory before STTC starts.
Use a source path without symlinks. The default dry run writes no project files.

```sh
sttc migrate astro ./old-site
sttc migrate astro ./old-site --json
```

The sorted inventory lists each relative file path, a candidate route where known,
and a reason for manual work. Only entries without a reason convert. The scan skips
top-level `.git`, `.astro`, `.snz`, `node_modules` and `dist`. It reports symlinks
without following them. It never imports source modules, runs Astro or installs
dependencies. Keep the report private if filenames are sensitive.

The rehearsal assumes Astro's default `src/pages` and directory URLs. Review config,
integrations, redirects and public assets separately. The inventory cannot infer
custom routes or changes an integration makes to rendered pages.

## What converts

Use lowercase ASCII letters, digits and hyphens in route segments. An `index.astro`
maps to its directory. The entire document must match this shape.

```html
<html>
  <head><title>Field Notes</title></head>
  <body>
    <main>
      <h1>Field Notes</h1>
      <p>Small editions from the coast.</p>
      <a href="/work/tides/">Tide charts</a>
    </main>
  </body>
</html>
```

Only plain text in headings, paragraphs and standalone links is supported.
Links need a double-quoted root-relative directory path to another supported
route or the page itself. Frontmatter, expressions, entities, nested markup,
additional attributes, styles, scripts, conflicts and ambiguous paths leave
the entire page manual. So do duplicate generated heading IDs, tabs or line breaks
in block text and line breaks between adjacent links. Symlinks can hide conflicting pages,
so matching routes and descendants stay manual without reading the targets.
A link to a manual page makes its callers manual too.

## Write a rehearsal

After reviewing the inventory, opt in with a new sibling path under an existing,
trusted directory. Keep both trees and their mounts stable while the operation runs.
STTC checks destination ancestors against the device and inode of every directory
it scans. It stops if it encounters a source directory twice, including a mount cycle.
It cannot detect separate mounts of directories inside excluded trees. Keep the
destination outside those trees and their aliases.

```sh
sttc migrate astro ./old-site --write ./rehearsal
```

The command rescans, refuses overlapping roots, traversal, symlink parents and
existing destinations (including empty ones), then runs STTC's own starter creation.
It removes starter header and footer references, maps titles to SEO and copies main
contents into page files. The starter home remains when no home converts. The
starter 404, site metadata, styling and runtime remain. Replace defaults and port
manual work before launch. A failed write can leave a partial new directory.
Inspect it and use a new path for the next run.

In the new directory, run `bun install` and `bun run build`. Compare the converted
paths, titles, headings, links and visible text with your existing site. Run
`bun run typecheck` and `bun run check --json --launch` after replacing the starter
metadata and social image. The starter fails launch checks until you do.

## Reproduce the comparison

Run `bun run browser:install` then `bun framework/benchmarks/astro-migration/run.ts`
in this repository. Only the original Field Notes example runs in Astro, using
the marketing benchmark's frozen package and lockfile in a temporary directory.
The script prints that directory, verifies both builds' HTML paths and compares
two pages in Chromium. It checks titles, heading levels and text, link destinations
and labels, and visible body text with whitespace collapsed. It changes each
of those measurements in the browser to prove drift fails comparison. The
dynamic archive, adjacent links on separate lines and wrapped heading stay manual. This check covers content, not visual parity.
