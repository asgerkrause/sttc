# Check template paths and generate editor types

From a created project, run `bun node_modules/@byak/sttc/framework/build/editor-types.ts`.
In the STTC checkout, run `bun framework/build/editor-types.ts`. Rerun after changing contracts or data.

If you import generated types, generate them after `bun install` and **before** `bun run typecheck` or `bun run doctor`.
Do this on every fresh clone and in CI. Git ignores `.snz/`, and `doctor` runs TypeScript first.

The command checks authored pages, components and the shell. An adjacent letter swap in a dotted path exits with status 1.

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
`Site` describes the parsed site configuration. `TemplateData` describes each file's inline and external JSON data.
Arrays combine all observed rows. Keys missing from some rows become optional. Empty arrays have unknown elements.

The check follows loop aliases, sort keys, conditions and filtered placeholders. It skips comments, scripts and styles.
Other close matches print a warning with the file, line, path and nearest key. Generation still completes.
For example, `item.line2` beside `line1` may be optional, while `item.tag` beside `tags` may be a typo.
The check considers one edit for short keys and up to two for keys of five or more characters.
It recognizes both `site.author` and `site.authors`. A key present in any row counts as known.
Unknown roots and empty arrays provide no evidence for a suggestion.

This opt-in check leaves ordinary builds and escaping unchanged. Run `bun run check` separately for renderer validation.
