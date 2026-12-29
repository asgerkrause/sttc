# Check template paths and generate editor types

From the root of a created project, run the installed CLI.

```sh
bun install
bunx --no-install sttc types
bun run typecheck
```

Installation skips generation. Rerun `sttc types` after changing contracts or data.
STTC writes only `.snz/template-types.d.ts` and `.snz/html-custom-data.json`. It leaves site source and editor settings alone.
Generation runs trusted project loaders, which can have their own side effects.
Use [`sttc types --json`](./cli-output.md#editor-data) for machine-readable diagnostics.
In the STTC checkout, run `bun framework/cli/sttc.ts types`. Direct invocation of `framework/build/editor-types.ts` also works.

If you import generated types, generate them after `bun install` and **before** `bun run typecheck` or `bun run doctor`.
Do this on every fresh clone and in CI. Git ignores `.snz/`, and `doctor` runs TypeScript first.

The command checks authored pages, components, content templates and the shell. An adjacent letter swap in a dotted path exits with status 1.

```text
BuildError: Unknown template path "person.bio.nmae" (src/components/People.html:11)
  hint: Did you mean "person.bio.name"?
```

On success it replaces `.snz/template-types.d.ts`. Import types from a file such as `src/app.ts`.

```ts
import type { ComponentAttrs, Site, TemplateData } from '../.snz/template-types'

type SectionInputs = ComponentAttrs['Section']
type SiteName = Site['name']
type HomeData = TemplateData['src/pages/index.html']
```

`ComponentAttrs` reads required markers and enum choices from [component contracts](./components.md).
`Site` describes the parsed site configuration. `TemplateData` describes JSON data in authored pages, components and the shell, plus content template fields.
Arrays combine all observed rows. Keys missing from some rows become optional. Empty arrays have unknown elements.

The check follows loop aliases, sort keys, conditions and filtered placeholders. It skips comments, scripts and styles.
Other close matches print a warning with the file, line, path and nearest key. Generation still completes.
For example, `item.line2` beside `line1` may be optional, while `item.tag` beside `tags` may be a typo.
The check considers one edit for short keys and up to two for keys of five or more characters.
It recognizes both `site.author` and `site.authors`. A key present in any row counts as known.
Unknown roots and empty arrays provide no evidence for a suggestion.

This opt-in check leaves ordinary builds and escaping unchanged. Run `bun run check` separately for renderer validation.

## HTML completions

The same command writes `.snz/html-custom-data.json` from the component contracts. To enable completions in VS Code,
add this entry to your workspace settings. The command leaves editor settings alone.

```json
{
  "html.customData": [".snz/html-custom-data.json"]
}
```

Open an HTML page and request suggestions between the quotes in `<Section c="" />`.
The starter offers `sm` and `lg`. Required attributes have “Required.” in their description.
The renderer enforces the contract when you build.

## Content templates

Generation checks files under `src/templates/` and groups records
by template, including collections that share a template. It skips drafts unless you set `SNZ_DEV=1`.
A draft target is unavailable to a published record in the default mode. Skipped drafts contribute no
values to declarations and do not run loaders. The checker remembers only whether a draft declares
a field named `site` for that template.

Content templates receive record fields or generated page data. They cannot load `data-snz` scripts or read
the global `site` configuration. Move those lookups into a component. A record field or loop alias named
`site` still works. In `posts-index.html` and `tags.html`, loop over `posts` to access post front matter.

The checker skips global `site.*` diagnostics when a template has no observed data or a draft declares
`site`. With published records and no evidence of a `site` field, even `{#if site.url}` is ambiguous.
The checker reports it because a global lookup would silently fail. Use a distinct name such as
`venue.url` for an optional field that no record supplies yet.

For example, a Markdown case with `studio: north` and `rows: [1, 0]` can reference a YAML studio record with
`rows: [Blue, Green]`. Enable loaders on both collections. In the case loader, use the validated target rows.

```ts
import type { CollectionLoader } from '@byak/sttc/framework/types/collections'

export default (({ reference, select }) => {
  const studio = reference('studio', 'studios')
  return { studio, selected: select('rows', studio.rows) }
}) satisfies CollectionLoader
```

The case template can use `{{studio.title}}` and `{#each selected as color}{{color}}{/each}`.
In TypeScript, `TemplateData['src/templates/case.html']['selected']` is `string[]` for these rows.
Selections require one or more distinct, in-range integer indices. Invalid references and selections point to the source record.
Types describe observed values. A field absent from every record has no inferred type.

For programmatic use, import `generateEditorTypes` from the same module and run it in the project directory.
It returns `{ warnings }` with structured diagnostics and throws on failure. Pass a callback to
`generateEditorTypes(onWarning)` to receive each warning even if a later check fails.
The programmatic API is silent. Direct invocation and the text CLI print diagnostics to stderr.
