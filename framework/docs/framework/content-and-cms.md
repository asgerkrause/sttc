# Content and CMS

CMS is optional. Start with:

```bash
bun run new cms
bun run new post hello-world
bun run new collection projects --route work/{slug} --template project
```

`new cms` creates PagesCMS configuration, `content/posts/`, an image input, and `src/templates/post.html`. Authored pages remain in `src/pages/`.

## Posts

`posts` is an ordinary collection with defaults: records in `content/posts/`, template `src/templates/post.html`, route `insights/{slug}`. Posts require title, date, and description. Drafts are excluded from production and included in development. Tags generate `/tags/` and `/tags/{tag}/`. Tag and heading slugs use one shared `slugify`: `ø` → `o`, `æ` → `ae`, `ß` → `ss`, `å` → `a`, other accents drop their marks (`Ærø` → `aero`). Posts generate the index at the route prefix (`/insights/` by default), RSS, JSON Feed, and `BlogPosting` schema. Feeds are written only when at least one public post exists.

To change the posts route, declare `posts` in `content/collections.json`; `route`, `template`, `path`, and `required` override the defaults, and the index moves to the new prefix:

```json
{
  "collections": [
    { "name": "posts", "route": "blog/{slug}" }
  ]
}
```

New post and collection templates let the renderer derive the canonical URL from the route and slug. When moving a collection that uses an older template, remove the fixed `path` attribute from its `<SEO />` directive. Explicit paths must match the route.

The generated index and tag pages use renderer markup unless the project supplies `src/templates/posts-index.html` or `src/templates/tags.html`. `posts-index.html` receives `title`, `path`, `items` (a rendered link list), and `posts` (front matter plus `slug`, `path`, and `tags`) for `{#each}`; `tags.html` receives `tag` in place of `title`. `{{tagsHtml}}` renders a tag as a plain link when its page exists, and as text when it does not. A tag that only drafts, unlisted posts, or custom records use gets no generated page. The `/tags/` index has no template override.

`date` takes `YYYY-MM-DD`, an ISO date with a time and offset, or another date JavaScript can parse. A date without a time zone is UTC, on every build machine. The modified date is the first valid value of `dateModified`, `modified`, and `updated`. Sitemap `lastmod`, the route manifest, `article:modified_time`, and `BlogPosting` all use it. Without one, `lastmod` falls back to `date`. The build never reads file modification time.

## Custom collections

`bun run new collection` scaffolds a custom record type. Collection definitions declare source path, template, route pattern, label, and required fields. Templates use HTML, renderer directives, components, placeholders, conditionals, and build-time loops. A content template may not carry a `<style>` block; put content styles in a component `<style>` or `src/styles.css`. See [`framework/docs/decisions/custom-content-collections.md`](../decisions/custom-content-collections.md) for the full model.

## Typed collections

Set `"loader": true` on a collection in `content/collections.json` to read one record per `.yaml`, `.yml`, `.json`, or `.md` file. Without it, only Markdown files become routes. Keep unrelated data outside enabled folders.

```json
[
  { "name": "cases", "path": "content/cases", "route": "work/{slug}", "template": "case.html", "loader": true },
  { "name": "studios", "path": "content/studios", "route": "studios/{slug}", "template": "studio.html", "loader": true }
]
```

Each enabled collection needs a trusted build-time module in `src/collections/<name>.ts`. Keep these modules outside CMS editing permissions. A loader receives untrusted fields and returns validated or derived fields synchronously. The renderer merges them over the source fields before checking required fields and rendering. The source controls the slug, draft status and Markdown body.

For `content/studios/north.json`, use `{"title":"North","rows":["Blue","Green"]}`. Validate the row type in `src/collections/studios.ts`.

```ts
import type { CollectionLoader } from '@byak/sttc/framework/types/collections'

export default (({ data, invalid }) => {
  const rows = data.rows
  if (!Array.isArray(rows) || !rows.every(row => typeof row === 'string')) return invalid('rows', 'Expected text rows')
  return { rows }
}) satisfies CollectionLoader<{ rows: string[] }>
```

In `content/cases/port.yaml`, select two rows in display order.

```yaml
title: Harbor
studio: north
rows: [1, 0]
body: "**Open**"
```

Resolve the studio in `src/collections/cases.ts`.

```ts
import type { CollectionLoader } from '@byak/sttc/framework/types/collections'

export default (({ reference, select }) => {
  const studio = reference('studio', 'studios')
  return { studio, selected: select('rows', studio.rows) }
}) satisfies CollectionLoader
```

Use `<article><h1>{{title}}</h1>{{body}}</article>` in `src/templates/studio.html`. In `src/templates/case.html`, the following prints Green before Blue.

```html
<article><h1>{{title}}</h1><p>{{studio.title}}</p>
{#each selected as row}<p>{{row}}</p>{/each}{{body}}</article>
```

- `reference(field, collection)` reads a slug from the named field and returns the target's merged fields excluding the structured Markdown body. Targets can appear later in the config. Missing, circular and production references to drafts fail the build.
- `select(field, rows)` requires a nonempty array of distinct zero-based integer indices in range.
- `invalid(field, message)` stops the build at the record and field. Write one top-level field per line for clear diagnostics. YAML literal blocks preserve line numbers. Quoted and folded bodies report the body key. JSON syntax errors point to the file start.
- Structured records accept a boolean `draft` and an optional Markdown string `body`. Markdown files retain YAML front matter and their own body. Normal escaping, media checks and slug rules apply.
- In Pages CMS, match the folder and file format in `.pages.yml`. Store the referenced slug as text and indices as numbers. Existing Markdown collections keep their YAML front matter configuration. The renderer reads the files directly and leaves editor configuration alone.

Run `bun run dev` to rebuild dependent pages after record or loader edits. Run `bun run doctor` to check TypeScript and the site before shipping.

## Markdown

Front matter is YAML. Files may use Windows line endings and start with a byte order mark. Malformed YAML fails the build with the file and the line that breaks the block; a line numbered 1 is the opening `---`.

Front matter may set `slug` to override the filename as the URL slug. Use lowercase letters, digits, and single hyphens (`acme-project`); any other value fails with the file and line. A duplicate slug fails like any duplicate route.

Markdown renders at build time through `framework/build/markdown.ts`. Unsafe HTML, unsafe URL protocols, and unsupported media references fail with the file and line. HTML inside a component meets the same rules. See [Markdown rendering](../decisions/markdown-rendering.md) for the supported syntax and the rules.

A heading takes its id from its text, and a heading without Latin letters or digits gets no id. Two headings with the same text fail the build; reword one of them. Write spaces in media file names as `%20` (`/assets/files/my%20doc.pdf`, `image: /src/images/my%20photo.png`); raw spaces are parsed only in `[label](</assets/files/my doc.pdf>)`, and never in image paths. `<Image src="...">` still takes a logical name without spaces. The route Markdown mirrors that discovery emits keep links inside list items and table cells.

## Ownership

All route owners share one slug registry. Duplicate authored, content, or generated URLs fail loudly. Media references are normalized through configured public image roots and unsafe paths are rejected. Paths and absolute URLs on this site change; URLs on other hosts and code in the body stay as written. `feed.json` publishes the normalized paths.
