# STTC

STTC (`@byak/sttc`) is an HTML-first static site renderer for Bun. You write routes and components as plain HTML files. The build turns them into a static `dist/` folder with one full HTML document per route, responsive images, and SEO and discovery files.

STTC fits small brochure, marketing, and studio sites that should ship as static files. It is not a wrapper around React, Vue, Svelte, or Vite. It has no virtual DOM, no hydration, and no client router. Navigation is native page loads, with speculation-rules prefetch and optional cross-document view transitions.

## Requirements

- [Bun](https://bun.sh) 1.4.4 or later. STTC runs on Bun only; it does not support Node or npm scripts.

## Quick start

```bash
bunx @byak/sttc@latest create my-site
cd my-site
bun install
bun run dev
```

`create` copies the starter into a new or empty directory and refuses to write into a non-empty one. `bun run dev` builds the site, serves `dist/` on `http://127.0.0.1:3000` by default, and reloads the tab after each rebuild.

Try the [story, signup and booking example](./framework/docs/framework/marketing-recipe.md) to edit one title across two pages and rehearse both forms locally. After `bun install`, open `node_modules/@byak/sttc/framework/docs/framework/marketing-recipe.md` in the created site.

For a marketing site, follow the [brief and launch walkthrough](templates/default/.agents/skills/snz-marketing/SKILL.md). People and agents use the same source and commands. In an installed site, `bun run new --help` shows examples without changing files. After an upgrade, `bun run skills sync --check` reports pending updates. Run `bun run skills sync` to apply them. A local edit stops the sync before it writes anything.

## Features

- **HTML routes.** Each file under `src/pages/` becomes a route: `src/pages/about.html` builds to `/about/`.
- **Build-time components.** One `src/components/PascalCase.html` file per component, with declared attributes, slots, `{#if}` and `{#each}` blocks, an optional lifecycle `<script>`, and an optional colocated `<style>`. A malformed component fails the build and names the file and page.
- **SEO and discovery output.** A route sets `title`, `description`, and an optional `image` through `<SEO />`. Site defaults come from `src/site.json`. The build emits canonical and Open Graph tags, JSON-LD, a sitemap, `llms.txt`, `llms-full.txt`, Markdown and JSON versions of each route, and RSS and JSON feeds once a public post exists.
- **Images.** `<Image src="hero" alt="…" />` turns a master in `src/images/` into WebP files with responsive variants and intrinsic dimensions.
- **Optional content.** `bun run new cms` adds Markdown posts, tags, feeds, and a PagesCMS configuration. `bun run new collection <name>` adds a custom collection.
- **Checks.** `bun run build` ends with `check`, which fails on broken internal links, unresolved placeholders, and missing discovery output. `bun run doctor -- --launch` also rejects the starter's placeholder URL, metadata, and share image.
- **Small runtime.** `window.snz` mounts component scripts and dispatches `snz:page` and `snz:track` events. It loads no analytics provider.
- **Project-owned CSS.** The renderer adds no CSS. The starter includes a copy of the Craft v3 CSS system in `src/styles/`, which you can change or delete.

## Project layout

A site created with `create` has this source layout:

```text
src/
  shell.html        document shell
  site.json         site name, URL, and SEO defaults
  app.ts            project TypeScript entry
  styles.css        project CSS entry
  styles/           project-owned Craft v3 CSS
  pages/            routes (index.html, 404.html)
  components/       Header, Footer, Section, Logo, Image, Video, Grid
  images/           image masters
  videos/           public video files
  files/            public raw files
content/            optional Markdown records, added by `bun run new cms`
dist/               build output; do not edit
```

A route can start with a `<head>` wrapper that holds its `<SEO />` directive:

```html
<head>
  <SEO title="About" description="What this organization does." />
</head>

<Section id="about">
  <h1>About</h1>
  <p>Page content.</p>
</Section>
```

A component declares its contract in a leading comment:

```html
<!-- src/components/Hero.html -->
<!--
  @desc Introductory content block.
  @attr id! Meaningful section id.
  @attr title! Visible heading.
-->
<section id="{{id}}">
  <h1>{{title}}</h1>
  <div>{{slot}}</div>
</section>
```

## Commands

Run these inside a created site:

| Command | Effect |
|---|---|
| `bun run dev` | Build on change and serve `dist/` with live reload on port 3000. |
| `bun run build` | Build `dist/`, then run `check`. |
| `bun run preview` | Serve the built `dist/` on port 4173 with gzip and cache headers. |
| `bun run check` | Check renderer contracts in `dist/`. |
| `bun run doctor` | Typecheck, then run `check`. Add `-- --launch` for the production gate. |
| `bun run new route pricing` | Add `src/pages/pricing.html`. |
| `bun run new component Hero` | Add `src/components/Hero.html`. |
| `bun run new cms` | Add the content and PagesCMS files. |

## Documentation

- [Components](./framework/docs/framework/components.md)
- [Runtime](./framework/docs/framework/runtime.md)
- [SEO, AEO, and GEO](./framework/docs/framework/seo-aeo-geo.md)
- [Content and CMS](./framework/docs/framework/content-and-cms.md)
- [Images](./framework/docs/framework/images.md)
- [Deploy and launch](./framework/docs/framework/deploy-and-launch.md)
- [JSON command output](./framework/docs/framework/cli-output.md)
- [Browser verification](./framework/docs/framework/browser-testing.md)
- [Consumer upgrade smoke](./framework/docs/framework/consumer-upgrades.md)
- [Agent task evaluation](./framework/benchmarks/agent-tasks.md)
- [Design decisions](./framework/docs/decisions/README.md)

## Working on STTC

This repository is both the renderer and a site built with it. `framework/` holds the renderer, `templates/default/` is the starter that `create` copies, and `src/` is the project's own site. [`AGENTS.md`](./AGENTS.md) lists the full command set and source contracts.

```bash
bun install
bun run framework:verify
bun run browser:install
bun run test:browser --seeds
```

`framework:verify` typechecks, runs `check`, runs the framework tests, and exercises fresh creation and a customized historical consumer with the packed package. Browser tooling is development-only. CI runs `bun run test:browser --seeds` separately on Bun 1.4.4 and 1.5.0. Release verification runs it on Bun 1.4.4.

The seeded browser checks include signup and booking. To run just those checks after installing Chromium, run `bun framework/tests/browser/marketing-recipe.ts` from the repository root. The loopback server validates a synthetic email address and, for bookings, a session. Chromium checks keyboard validation, rejection, retry and exactly one conversion per confirmed form. The server sends no email and reserves no seats.

For faster local feedback with Bun 1.5, run these optional checks from the repository root.

```bash
bun lint --no-script --threads=4 --deny-warnings
bun check --no-script -i --tsBuildInfoFile .snz/tsconfig.tsbuildinfo
```

The second command checks TypeScript incrementally. Use `bun run check` to build and validate the site. Keep `bun run framework:verify` for integration.

For automation, `bun run build --json` and `bun run check --json` emit one versioned JSON result. `check` normally builds first; use `--skip-build` only to inspect existing output. For handoff use a fresh `bun run check --json --launch` with `SNZ_DEV` unset. Accept success only when the exit status and JSON result both indicate success. Run typechecking separately; the `doctor` script's compiler output is not part of the JSON protocol.

## License

STTC is released under the [MIT License](./LICENSE).

The site in this repository uses two fonts under the SIL Open Font License 1.1: Inter (`src/styles/sans.woff`) and Geist Mono (`src/styles/mono.woff`). Their notices and license are in [`src/styles/OFL.txt`](./src/styles/OFL.txt). The starter ships no font files.
