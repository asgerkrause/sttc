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

## Markdown

Front matter is YAML. Files may use Windows line endings and start with a byte order mark. Malformed YAML fails the build with the file and the line that breaks the block; a line numbered 1 is the opening `---`.

Front matter may set `slug` to override the filename as the URL slug. Use lowercase letters, digits, and single hyphens (`acme-project`); any other value fails with the file and line. A duplicate slug fails like any duplicate route.

Markdown renders at build time through `framework/build/markdown.ts`. Unsafe HTML, unsafe URL protocols, and unsupported media references fail with the file and line. HTML inside a component meets the same rules. See [Markdown rendering](../decisions/markdown-rendering.md) for the supported syntax and the rules.

A heading takes its id from its text, and a heading without Latin letters or digits gets no id. Two headings with the same text fail the build; reword one of them. Write spaces in media file names as `%20` (`/assets/files/my%20doc.pdf`, `image: /src/images/my%20photo.png`); raw spaces are parsed only in `[label](</assets/files/my doc.pdf>)`, and never in image paths. `<Image src="...">` still takes a logical name without spaces. The route Markdown mirrors that discovery emits keep links inside list items and table cells.

## Ownership

All route owners share one slug registry. Duplicate authored, content, or generated URLs fail loudly. Media references are normalized through configured public image roots and unsafe paths are rejected. Paths and absolute URLs on this site change; URLs on other hosts and code in the body stay as written. `feed.json` publishes the normalized paths.
