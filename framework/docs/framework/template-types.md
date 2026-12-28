# Check template paths and generate editor types

From a created project, run `bun node_modules/@byak/sttc/framework/build/editor-types.ts`.
In the STTC checkout, run `bun framework/build/editor-types.ts`. Rerun after changing contracts or data.

The command checks authored pages, components and the shell. A close miss in a dotted path exits with status 1.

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
It looks for close spellings under known objects. An absent optional key can resemble a typo.
Include a representative row with that key if needed. Unknown roots and empty arrays provide no evidence for a suggestion.
This opt-in check leaves ordinary builds and escaping unchanged. Run `bun run check` separately for renderer validation.
