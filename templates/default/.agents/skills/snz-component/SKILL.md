---
name: snz-component
description: Use when adding or changing an STTC build-time component or composing the seven starter components.
---
<!-- @snz-skill snz-component d98d26dab547d161948cd793d9b8c508a872dc755db7b440576fc1615e8245df -->

# STTC Component

## Principle

Keep components atomic, semantic, source-owned, and replaceable. The renderer supplies compilation; the project supplies presentation.

## Workflow

1. Read `AGENTS.md` and `.snz/components-catalog.md` from the site root. Run `bun run build` if the catalog is missing. For component syntax, read `node_modules/@byak/sttc/framework/docs/framework/components.md`.
2. Search `src/components/` and route usage. Reuse `Header`, `Footer`, `Section`, `Logo`, `Image`, `Video`, or `Grid` when the contract matches.
3. Otherwise scaffold one component with `bun run new component <PascalName>`.
4. Keep the leading schema, semantic markup, slots, optional lifecycle script, and optional component style in one file.
5. Use shared public facts from `src/site.json` directly, for example `{{site.contact.email}}`. Local component data or a declared `site` input takes precedence. Use attrs for instance content, state, labels and IDs. Do not create a prop per CSS declaration.
6. Follow the project's CSS system when styles are requested; the starter’s Craft files belong to the project.
7. Add runtime code only when native HTML cannot own the behavior. Return cleanup and guard active work with `snz.onActive` or `snz.onVisible`.
8. Never edit `dist/` or the generated component catalog. Run `bun run build`.

## Stop conditions

- A retained or local component already matches: reuse it.
- Route, content, accessibility, or data intent is unknown: ask before inventing it.
- A dependency or runtime framework is proposed without explicit authority.
- A command fails: follow its source file, line, and hint.

## Evidence

Return the component boundary, public attrs, changed files, and exact verification result.
